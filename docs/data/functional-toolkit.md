# The Functional Toolkit

These helpers work on ordinary TypeScript values. You can use them without running an `Effect`.

| Decision | Choose by the result you need |
| --- | --- |
| Test or dispatch? | [Predicate](#predicate) for a boolean or type guard; [Match](#match) for a result per case; [Schema](./schema#schema) to decode unknown input |
| What counts as the same? | [Equivalence](#equivalence) for one operation; [Equal](#equal) and [Hash](#hash) for value keys; [Order](#order) to rank values, even when distinct values tie |
| What happens on empty input? | [Combiner](#combiner) only merges pairs; [Reducer](#reducer) also supplies the empty result |
| How should units travel? | A [Brand](#brand) is still assignable to its base type. A [Newtype](#newtype) requires explicit unwrapping |
| When can you round? | [Number](#number) for floating point; [BigInt](#bigint) for integers; [BigDecimal](#bigdecimal) for decimal amounts; [Rational](#rational) to defer rounding a quotient |
| Which representation? | [ByteSize](#bytesize) counts bytes, [Bytes](#bytes) operates on the bytes themselves, and [Base64](#base64), [Base64Url](#base64url), or [Hex](#hex) encodes them as text |

> **Official guides:** [Pattern Matching](https://effect.website/docs/v4/code-style/pattern-matching), [Branded Types](https://effect.website/docs/v4/code-style/branded-types), [Equal](https://effect.website/docs/v4/trait/equal), [Hash](https://effect.website/docs/v4/trait/hash), [Equivalence](https://effect.website/docs/v4/behaviour/equivalence), [Order](https://effect.website/docs/v4/behaviour/order), [BigDecimal](https://effect.website/docs/v4/data-types/bigdecimal), [Dual APIs](https://effect.website/docs/v4/code-style/dual); each is linked again, with any caveat, in the section it belongs to. These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

## Match

`effect/Match` — stable

Match cases in order; the first matching arm wins. Use `Match.type<YourUnion>()` for a reusable function, `Match.value(input)` for a one-off result, or `Match.fn(selector)` to branch on a value computed from several arguments.

**Coverage is a choice.** `Match.tag` dispatches on `_tag`, `Match.discriminator("kind")` on another field, and `Match.when` on a pattern or predicate. `Match.exhaustive` requires the remaining input type to be `never`. A boolean predicate may accept some values without ruling out any union member. Use `orElse` only if there is a meaningful default.

```ts
import { Match, pipe } from "effect"

type PerformanceRating =
  | { _tag: "Exceeds"; percentileRank: number }
  | { _tag: "Meets" }
  | { _tag: "Below"; pipPlan: string }

// Build a reusable merit-multiplier function — type inferred as (rating: PerformanceRating) => number
const meritMultiplier = pipe(
  Match.type<PerformanceRating>(),
  Match.tag("Exceeds", ({ percentileRank }) => percentileRank >= 90 ? 0.05 : 0.04),
  Match.tag("Meets",   ()                   => 0.02),
  Match.tag("Below",   ()                   => 0),
  Match.exhaustive   // compile error if any tag is unhandled
)

meritMultiplier({ _tag: "Exceeds", percentileRank: 95 }) // 0.05
meritMultiplier({ _tag: "Meets" })                       // 0.02
```

**One-shot matching.** Use `Match.value` when you have a value in hand:

```ts
import { Match } from "effect"

type PerformanceRating =
  | { _tag: "Exceeds"; percentileRank: number }
  | { _tag: "Meets" }
  | { _tag: "Below"; pipPlan: string }

const reviewNote = (rating: PerformanceRating) =>
  Match.value(rating).pipe(
    Match.tag("Exceeds", () => "Eligible for accelerated promotion"),
    Match.tag("Meets",   () => "Eligible for standard merit increase"),
    Match.tag("Below",   ({ pipPlan }) => `On PIP: ${pipPlan}`),
    Match.exhaustive
  )

reviewNote({ _tag: "Below", pipPlan: "Q3-improvement" })
```

**Structural patterns.** For a known object union, `Match.when`, `whenOr`, `whenAnd`, and `not` reject top-level pattern keys absent from every variant. Tuple patterns match a **prefix**, not an exact length: `[1]` matches `[1, 2]` and narrows the first element without losing the tail. An array shorter than the pattern never matches.

```ts
import { Match, pipe } from "effect"

const classifyRaise = pipe(
  Match.type<unknown>(),
  Match.when(Match.string,  (s) => `Named plan: ${s}`),
  Match.when(Match.number,  (n) => `Fixed amount: $${n}`),
  Match.when({ _tag: "Exceeds" }, () => "High performer — top-of-band eligible"),
  Match.orElse(() => "No raise recommendation")
)
```

**Advanced arms.**

Key APIs: `Match.tag`, `Match.tags`, `Match.tagsExhaustive`, `Match.tagStartsWith`, `Match.when`, `Match.whenOr`, `Match.whenAnd`, `Match.whenFilter`, `Match.not`, `Match.discriminator`, `Match.discriminators`, `Match.discriminatorsExhaustive`, `Match.instanceOf`, `Match.is`

Built-in predicates (usable at the top level or nested inside an object pattern): `Match.string`, `Match.nonEmptyString`, `Match.number`, `Match.boolean`, `Match.bigint`, `Match.symbol`, `Match.date`, `Match.record`, `Match.null`, `Match.undefined`, `Match.defined`, `Match.any`, `Match.is(...literals)`, `Match.instanceOf(Class)`. Any `(value) => boolean` also works as a field pattern: `{ level: (n) => n >= 3 }`.

`Match.tag("Exceeds", "Meets", handler)` handles multiple tags in one arm. `Match.not(pattern, handler)` inverts a pattern. `Match.tagStartsWith("Comp", handler)` handles namespaced tags. Put `Match.withReturnType<R>()` **before the first arm** to constrain all handlers. For a complete `_tag` table without a pipeline, use `Match.typeTags<Union>()(handlers)` or `Match.valueTags(input, handlers)`.

**Literal unions as a handler table.** `Match.literals({ ... })` (unstable) maps finite string or number literals to handlers, each receiving its literal; handled literals leave the remaining input, so close the matcher with `orElse` or another arm. `Match.literalsExhaustive({ ... })` (unstable) requires a handler for every remaining member and closes the matcher, so a new literal, a widened `string`/`number`, or any non-literal member is a compile error. Keys that are not members of the input are rejected, and so is a union holding both a number and its string spelling (`1 | "1"`), since they share one runtime key.

**Conditional handler tables.** In `Match.tags`, `Match.discriminators`, and `Match.literals`, a key whose handler is `undefined` (for example `{ Meets: canPromote ? promote : undefined }`) is skipped at runtime, and a key whose handler type admits `undefined` does not count as handled. Those members stay in the remaining input, so a later arm, `orElse`, or `exhaustive` must still account for them.

```ts
import { Match } from "effect"

type ReviewStatus = "draft" | "submitted" | "calibrated" | "final"

const isEditable = Match.type<ReviewStatus>().pipe(
  Match.literals({ draft: () => true, submitted: () => true }),
  Match.orElse(() => false)
)

const statusLabel = Match.type<ReviewStatus>().pipe(
  Match.literalsExhaustive({
    draft: () => "Draft",
    submitted: () => "Awaiting calibration",
    calibrated: () => "Calibrated",
    final: () => "Final"
  })
)

isEditable("calibrated") // false
statusLabel("submitted") // "Awaiting calibration"
```

**Matching on several arguments.** `Match.fn` builds a reusable matcher from a selector over the function's arguments; handlers receive the narrowed selected value first, then the original arguments:

```ts
import { Match } from "effect"

type Rating = "exceeds" | "meets" | "below"

const meritNote = Match.fn((currency: string, rating: Rating) => rating).pipe(
  Match.when("exceeds", (_rating, currency) => `top-of-band review in ${currency}`),
  Match.when("meets", (_rating, currency) => `standard merit in ${currency}`),
  Match.when("below", () => "no adjustment"),
  Match.exhaustive
)

meritNote("USD", "meets") // "standard merit in USD"
```

The table-style arms — `tags`, `tagsExhaustive`, `tagStartsWith`, `discriminator`, `discriminatorStartsWith`, `discriminators`, `discriminatorsExhaustive`, `literals`, and `literalsExhaustive` — also accept a `Match.fn` matcher and pass the original arguments after the narrowed value. Handlers of `Match.type` and `Match.value` matchers receive only the input.

**Parse once, then match.** `Match.whenFilter(filter, handler)` runs a [`Filter`](../foundations/errors-option-result#filter) when the case is reached and hands the handler the filter's pass value, so a case that both decides and computes (trimming, parsing, normalising) does the work once. When the filter fails, its failure value is discarded and matching continues with the original input. Because a filter can reject anything, the case never removes members from the remaining input, so it cannot make `Match.exhaustive` valid on its own.

```ts
import { Filter, Match, Option } from "effect"

const employeeNumber = Filter.fromPredicateOption((raw: string) => {
  const match = /^emp-(\d+)$/.exec(raw.trim())
  return Option.fromUndefinedOr(match?.[1]) // keep leading zeros and long identifiers
})

const describeRef = Match.type<string>().pipe(
  Match.when("", () => "empty"),
  Match.whenFilter(employeeNumber, (n) => `employee #${n}`),
  Match.orElse((raw) => `unknown reference ${raw}`)
)

describeRef(" emp-42 ") // "employee #42"
describeRef("dept-7")   // "unknown reference dept-7"
```

The finalizers of a `Match.value(x)` pipeline (`orElse`, `option`, `result`, `exhaustive`) type-check even when the type of `x` contains a generic type parameter, which makes one-shot matching usable inside generic functions.

### Closing a matcher

| Finalizer | Result when nothing matched | Use when |
| --- | --- | --- |
| `Match.exhaustive` | Compile error while cases remain | The input is a closed union and every member has a policy |
| `Match.tagsExhaustive({ ... })` | Compile error for a missing or unknown tag | The same, written as one handler table |
| `Match.literalsExhaustive({ ... })` | Compile error for a missing or unknown literal | The same table over a string/number literal union |
| `Match.orElse(fallback)` | The fallback's value | A deliberate default exists; never as a way to silence `exhaustive` |
| `Match.option` | `Option.none()` | A partial matcher feeding `Option` combinators |
| `Match.result` | `Result.fail(input)` — the selected value for `Match.fn` | The caller should see what was not handled |

```ts
import { Match } from "effect"

type Reviewer = { readonly role: "admin" | "analyst" | "viewer"; readonly level: number }

// Partial matcher: predicates nest inside object patterns, `option` closes it
const approvalLimit = Match.type<Reviewer>().pipe(
  Match.withReturnType<number>(), // first step, or it does not constrain the arms
  Match.when({ role: "admin" }, () => 50_000),
  Match.when({ role: "analyst", level: (n) => n >= 3 }, () => 10_000),
  Match.option
)
approvalLimit({ role: "admin", level: 1 })  // Option.some(50000)
approvalLimit({ role: "viewer", level: 9 }) // Option.none()

// Policy table over an error union: a new variant is a compile error right here
type RaiseError =
  | { readonly _tag: "BudgetExceeded"; readonly overBy: number }
  | { readonly _tag: "OutOfBand" }
  | { readonly _tag: "HrisUnavailable" }

const httpStatus = Match.type<RaiseError>().pipe(
  Match.tagsExhaustive({
    BudgetExceeded: () => 409,
    OutOfBand: () => 422,
    HrisUnavailable: () => 503
  })
)
httpStatus({ _tag: "OutOfBand" }) // 422
```

Adding `Unauthorized` to `RaiseError` now breaks the `httpStatus` table at compile time instead of silently assigning a default status. This proves coverage of the **declared** union, not the shape of external data. An unexpected runtime value can make `exhaustive` throw. Decode first; see also [Effect error handling](../foundations/errors-option-result#effect-error-handling).

**Reach for it when** adding a union member should force a decision at each policy table.

Official guide: [Pattern Matching](https://effect.website/docs/v4/code-style/pattern-matching).

## Order

`effect/Order` — stable

A comparator `Order<A>` returns `-1`, `0`, or `1`. A zero means **tied by this rule**, not necessarily `Equal.equals`. Use `Order.combine` to break ties with a second comparator, or `Order.flip` to reverse a single criterion.

`Order.Number` puts `NaN` before every other number, including `-Infinity`. `Order.Date` compares timestamps, so invalid dates also sort first. `Order.String` uses JavaScript string order, not locale collation. `Order.Boolean` puts `false` first, and `Order.BigInt` compares integers without converting them to numbers.

```ts
import { Order, Array as Arr } from "effect"

// Built-in primitives (Capitalized)
const byNum = Order.Number   // Order<number>
const byStr = Order.String   // Order<string>

// Derive an order from a field
const byLevel = Order.mapInput(Order.Number, (e: { level: number }) => e.level)

// Combine: primary sort by level, secondary sort by baseSalary within the same level
const byLevelThenSalary = Order.combine(
  Order.mapInput(Order.Number, (e: { level: number; baseSalary: number }) => e.level),
  Order.mapInput(Order.Number, (e: { level: number; baseSalary: number }) => e.baseSalary)
)

const employees = [
  { name: "Ana",  level: 3, baseSalary: 120_000 },
  { name: "Ben",  level: 2, baseSalary: 95_000  },
  { name: "Cara", level: 3, baseSalary: 115_000  },
]

// Array.sort takes an Order directly
const sorted = Arr.sort(employees, byLevelThenSalary)
// [Ben(L2,$95k), Cara(L3,$115k), Ana(L3,$120k)]

// Sort by CompBand level then by band label — Order.Struct builds a struct comparator
const byBand = Order.Struct({
  level: Order.Number,
  label: Order.String,
})
```

**Combinators at a glance:**

Key APIs: Order.make, Order.mapInput, Order.combine, Order.combineAll, Order.flip, Order.Tuple, Order.Struct, Order.min, Order.max, Order.clamp, Order.isBetween, Order.isLessThan, Order.isGreaterThan, Order.isLessThanOrEqualTo, Order.isGreaterThanOrEqualTo

`Order.Struct({ level: Order.Number, name: Order.String })` compares level before name. It discovers own enumerable string keys in `Object.keys` order, followed by enumerable symbols. If your field names look like array indexes, use `Order.combine` to make priority explicit.

> **Migration:** `Order.Struct` (and `Struct.makeOrder`, `Equivalence.Struct`, `Predicate.Struct`) now type their field map as `Record<PropertyKey, …>`, which a value typed by an `interface` does not satisfy because interfaces have no implicit index signature. Declare the map with `type Fields = { ... }`, or pass a copy: `Order.Struct({ ...fields })`. `Array.sort(values, order)` returns a **new** array; the native `values.sort(...)` mutates in place.

**Helpers derived from an `Order`.** Each takes the `Order` first and returns a function of the values: the comparison predicates `isLessThan`, `isLessThanOrEqualTo`, `isGreaterThan`, `isGreaterThanOrEqualTo`, plus `min`, `max`, `clamp`, and `isBetween`. `clamp` and `isBetween` take an options object, `{ minimum, maximum }` — not positional bounds — and both ends are inclusive. `clamp` returns the input itself when it compares equal to a bound, so for an `Order` over objects you get your value back, not the bound object.

```ts
import { Order } from "effect"

const band = { minimum: 90_000, maximum: 160_000 }

Order.clamp(Order.Number)(185_000, band)        // 160_000 (data-first)
Order.clamp(Order.Number)(band)(185_000)        // 160_000 (data-last, for pipe)
Order.isBetween(Order.Number)(band)(160_000)    // true — bounds are inclusive
Order.max(Order.Number)(120_000, 95_000)        // 120_000
Order.isLessThan(Order.Number)(95_000, 120_000) // true
```

**Reach for it when** sorting, selecting a minimum or maximum, and checking bounds should all follow the same rule.

Official guide: [Order](https://effect.website/docs/v4/behaviour/order).

## Equal

`effect/Equal` — stable

`Equal.equals` compares plain records and arrays structurally. `Data.Class` gets this default without implementing `Equal` itself. `HashMap` and `HashSet` use the protocol for lookup and membership. A custom `[Equal.symbol]` changes the meaning of equality wherever Effect uses that value, not just in one comparison.

Here an employee keeps the same identity across a promotion. Implement both methods: `Equal.Equal` extends `Hash.Hash`.

```ts
import { Equal, Hash } from "effect"

class Employee implements Equal.Equal {
  readonly id: string
  readonly name: string
  readonly level: number

  constructor(id: string, name: string, level: number) {
    this.id = id
    this.name = name
    this.level = level
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof Employee && this.id === that.id
  }

  [Hash.symbol](): number {
    return Hash.string(this.id)
  }
}

const emp1 = new Employee("emp-001", "Alice",  3)
const emp2 = new Employee("emp-001", "Alice",  4)
const emp3 = new Employee("emp-002", "Bob",    2)

Equal.equals(emp1, emp2) // true  — same id
Equal.equals(emp1, emp3) // false — different id
```

### Equality pitfalls and opt-outs

- **Keys count, not just visible fields.** Default record equality includes own non-enumerable properties, symbols, and prototype members such as methods. A class instance with methods differs from a plain literal with the same own fields. A non-callable `"~effect/Equal"` or `"~effect/Hash"` property in JSON is ordinary data. If only one ordinary record implements `Equal`, the pair is unequal.
- **Collections and scalars.** Arrays compare in order. Native `Map` and `Set` values compare structurally regardless of insertion order, but their own `get` and `has` still use reference identity for object keys. `NaN` equals `NaN`; dates compare by timestamp, including two invalid dates. Ordinary functions, DOM nodes, and DOM ranges compare by reference.
- **Typed arrays are not raw bytes.** `Equal` checks byte length, element count, and corresponding elements with `===`: `new Uint16Array([1])` and `new Int16Array([1])` compare equal, but two distinct `Float32Array`s containing `NaN` do not. `DataView`, `ArrayBuffer`, and `SharedArrayBuffer` compare bytes within their own kind; a detached buffer equals only itself. For byte sequences use [`Bytes.Equivalence`](#bytes) on `Uint8Array` views.
- **Mutable cells are not identity-keyed.** Two fresh [`Ref`](../concurrency/state-mutable-references#ref) values holding `1` compare equal, hash alike, and collapse to one `HashSet` member. The same applies to two [`MutableRef`](../concurrency/state-mutable-references#mutableref) values. Don't use the cells themselves as keys. Wrap each once with `Equal.byReference(cell)` if you need identity.
- **Compared values must stay frozen.** Effect can cache hashes per object and comparison results per pair. Mutating an object or its nested data can leave stale answers. Build a new value instead.
- **Opting out.** `Equal.byReference(obj)` returns a fresh identity proxy each time. Keep and reuse that proxy as the key; it is not equal to the original. `Equal.byReferenceUnsafe(obj)` permanently opts the object itself out of structural comparison. Do that before using it as a key.

```ts
import { Equal } from "effect"

const recommendation = { employeeId: "emp-001", bps: 150 }

Equal.equals(recommendation, { employeeId: "emp-001", bps: 150 }) // true — structural by default
Equal.equals(NaN, NaN)                                            // true

// An incidental field makes "the same" record different
Equal.equals(
  { employeeId: "emp-001", requestId: "r-1" },
  { employeeId: "emp-001", requestId: "r-2" }
) // false

// Identity semantics on demand; the original object is untouched
const byIdentity = Equal.byReference(recommendation)
Equal.equals(byIdentity, { employeeId: "emp-001", bps: 150 }) // false
Equal.equals(byIdentity, byIdentity)                          // true
```

**Reach for it when** independently created values should act as the same [HashMap](./data-structures#hashmap) key or [HashSet](./data-structures#hashset) member.

Official guide: [Equal](https://effect.website/docs/v4/trait/equal).

## Hash

`effect/Hash` — stable

`Hash.hash(value)` produces a numeric fingerprint for in-process lookup. It hashes plain records and arrays structurally and delegates to `[Hash.symbol]()` on custom keys.

**Mental model.** Rarely called directly unless implementing a custom `Equal`. Compose hashes with `Hash.combine` for good distribution:

```ts
import { Hash } from "effect"

// Composing hashes for a composite key — e.g. (employeeId, cycleYear)
const h = Hash.combine(Hash.string("emp-001"))(Hash.number(2025))

// Helpers available
Hash.string("analyst@example.com")
Hash.number(3)
Hash.array(["L3", "Engineering", "NYC"])
Hash.structure({ departmentId: "eng", level: 3 })   // structureKeys over all own keys
const someObj = { employeeId: "emp-001" }
Hash.random(someObj)                                  // stable random hash per object identity
```

**Equal values must hash equally.** Hash collections use the hash to locate candidates, then check equality to handle collisions. `Equal.equals` can compare ordinary records without computing hashes first, but it checks custom hashes before calling `[Equal.symbol]`. A hash can use a stable subset of the compared fields. If equality ignores `level` but the hash changes after a promotion, two otherwise equivalent employees can miss each other in the map.

**Hash values are not a stable wire format.** They are small numeric fingerprints for in-process bucketing, not cryptographic digests, and the mixing `Hash.combine` and the structural hashers use is an implementation detail that can change between Effect versions. Never persist a hash, send it across a process boundary, or compare one computed by an old build against one computed by a new build — recompute instead.

**Reach for it when** implementing `[Hash.symbol]()` alongside custom equality.

Official guide: [Hash](https://effect.website/docs/v4/trait/hash).

## Equivalence

`effect/Equivalence` — stable

A simple function type `(a: A, b: A) => boolean` with combinators for building custom equality predicates outside the `Equal` protocol.

**Mental model.** Where `Equal` is a protocol for arbitrary cross-type comparison, `Equivalence` is a typed comparator for a specific type — lighter when you don't need the full protocol. Built-ins are Capitalized: `Equivalence.String`, `Equivalence.Number`, `Equivalence.Boolean`, `Equivalence.Date`. Compose into struct and tuple comparators:

```ts
import { Array, Equivalence } from "effect"

// Primitive equivalences (Capitalized exports)
Equivalence.String   // case-sensitive exact match
Equivalence.Number   // NaN-aware
Equivalence.Boolean
Equivalence.Date     // by getTime()

// Struct equivalence: compare comp bands by level and salary midpoint
const eqCompBand = Equivalence.Struct({
  level:  Equivalence.Number,
  midSalary: Equivalence.Number,
})

eqCompBand({ level: 3, midSalary: 130_000 }, { level: 3, midSalary: 130_000 })  // true

// Derive from an existing equivalence by projecting — compare employees by id only
const eqById = Equivalence.mapInput(
  Equivalence.String,
  (emp: { id: string }) => emp.id
)

const rows = [{ id: "e1", level: 3 }, { id: "e1", level: 4 }]
Array.dedupeWith(rows, eqById) // [{ id: "e1", level: 3 }] — keep the first match
Array.dedupe(rows)             // both rows — default equality still includes level
```

Key APIs: Equivalence.make, Equivalence.strictEqual, Equivalence.String / Number / Boolean / BigInt / Date, Equivalence.mapInput, Equivalence.combine, Equivalence.combineAll, Equivalence.Struct, Equivalence.Tuple, Equivalence.Array, Equivalence.Record

**The contract.** An `Equivalence` must be reflexive (`eq(a, a)`), symmetric (`eq(a, b)` implies `eq(b, a)`), and transitive. `Array.dedupeWith`, `groupWith`, and similar functions assume all three, so a hand-written `Equivalence.make` that breaks one (for example "within 5% of each other", which is not transitive) produces order-dependent results. `Equivalence.strictEqual<A>()` is the `===` instance for symbols and reference types, `Equal.asEquivalence()` adapts structural equality, and `Schema.toEquivalence(schema)` derives an instance from a schema instead of assembling one by hand.

**Reach for it when** one operation needs a narrower comparison without changing how the same values behave in a hash collection.

Official guides: [Equivalence](https://effect.website/docs/v4/behaviour/equivalence), [Schema-derived equivalence](https://effect.website/docs/v4/schema/equivalence).

## Ordering

`effect/Ordering` — stable

`Order<A>` is a comparator; `Ordering` is its result (`-1`, `0`, or `1`). `Ordering.reverse` flips a result and `Ordering.match` branches on it. `Ordering.Reducer.combineAll` stops at the first nonzero result, returning `0` on a tie or empty input.

```ts
import { Ordering } from "effect"

// Combine two sub-results: primary ordering wins, fall back to secondary on tie
const combined: Ordering.Ordering = firstResult !== 0 ? firstResult : secondResult
Ordering.reverse(-1)  // 1
Ordering.match(combined, { onLessThan: () => "lower band", onEqual: () => "same band", onGreaterThan: () => "higher band" })
```

## Combiner

`effect/Combiner` — stable

`Combiner<A>` merges two `A`s. Supply an associative operation if results must survive regrouping; `Combiner.make` wraps your function, it does not check that law. There is no empty result. For a minimum of a non-empty list, start from its first item rather than inventing a sentinel.

**Ties matter for objects.** `Combiner.min(order)` and `Combiner.max(order)` choose the **second** value on a tie. `Order.min(order)` and `Order.max(order)` choose the **first**.

```ts
import { Combiner, Number, String } from "effect"

// Sum two department merit budgets
const SumBudget = Combiner.make<number>((a, b) => a + b)
SumBudget.combine(120_000, 95_000)  // 215_000

// By picking the smaller/larger according to an Order — useful for capping budgets
const MinBudget = Combiner.min(Number.Order)
const MaxBudget = Combiner.max(Number.Order)

MinBudget.combine(120_000, 95_000)  // 95_000
MaxBudget.combine(120_000, 95_000)  // 120_000

// always keep the first / last value
const First = Combiner.first<string>()
const Last  = Combiner.last<string>()

// Intercalate: insert a separator between department codes
// Note: intercalate is curried — separator first, then combiner
const CommaSep = Combiner.intercalate(",")(String.ReducerConcat)
CommaSep.combine("HR", "ENG")  // "HR,ENG"

// Flip argument order (useful for non-commutative ops)
const Prepend = Combiner.flip(Combiner.make<string>((a, b) => a + b))
Prepend.combine("Engineering", "Senior ")  // "Senior Engineering"
```

**Reach for it when** merging pairs makes sense but an empty input has no natural answer.

## Reducer

`effect/Reducer` — stable

`Reducer<A>` adds an `initialValue` and `combineAll(iterable)` to a [Combiner](#combiner). Choose an identity that leaves other values unchanged. An empty sum gives `0`, an empty product `1`, and an empty concatenation `""`. If the caller must distinguish “no budgets” from “zero budget”, check for emptiness before folding.

```ts
import { Reducer, Number, String } from "effect"

// Custom reducer for summing merit budgets
const BudgetSum = Reducer.make<number>((a, b) => a + b, 0)

// Sum department merit budgets — returns 0 for an empty org
const departments = [120_000, 95_000, 80_000, 150_000]
const totalBudget = Number.ReducerSum.combineAll(departments) // 445_000
Number.ReducerSum.combineAll([])                              // 0

BudgetSum.combine(120_000, 95_000)  // 215_000
BudgetSum.initialValue               // 0

// Flip reverses arg order (prepend instead of append)
const Prepend = Reducer.flip(String.ReducerConcat)
Prepend.combineAll(["A", "B", "C"]) // "CBA"
```

**Reach for it when** empty input has a meaningful result and you want one reusable fold for arrays, sets, or other iterables.

## Brand

`effect/Brand` — stable

Nominal typing for TypeScript. A `Branded<string, "EmployeeId">` is a `string` at runtime but a distinct type at compile time.

`Brand.nominal` distinguishes values you already trust. Even its `.is` always returns `true`. `Brand.make` and `Brand.check` enforce invariants on an input of the base type. Call the constructor directly to throw on failure, `.result` to keep diagnostics, or `.option` if you only need success or absence. For `unknown`, decode with a [branded schema](./schema#7-branded-schemas).

```ts
import { Brand, Schema } from "effect"

// Nominal brand: no runtime validation or wrapper
type EmployeeId = string & Brand.Brand<"EmployeeId">
const EmployeeId = Brand.nominal<EmployeeId>()

const id: EmployeeId = EmployeeId("emp-001")   // fine
// const bad: EmployeeId = "emp-001"            // type error — just a string

// ── Refined brand (runtime validation) ───────────────────────────────────────
// Money in cents: must be a non-negative integer
type MoneyCents = number & Brand.Brand<"MoneyCents">
const MoneyCents = Brand.make<MoneyCents>(
  (n) => (Number.isSafeInteger(n) && n >= 0) || `Expected non-negative safe integer cents, got ${n}`
)

MoneyCents(1_250_000)    // represents $12,500.00
// MoneyCents(-1)         // throws BrandError at runtime

// Safe API — returns Result<MoneyCents, BrandError>
const result = MoneyCents.result(9_500_000) // Result.succeed(...)
const none   = MoneyCents.option(-1)        // Option.none()
const ok     = MoneyCents.is(1_000_000)     // true

// One distinct unit, several checks. A share count is not an amount of money.
type GrantShares = Brand.Branded<number, "GrantShares">
const GrantShares = Brand.check<GrantShares>(
  Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100_000)
)
GrantShares.option(0) // Option.none()
```

**Several checks or several brands?** `GrantShares` above has one brand with three checks. Use `Brand.all` when the result should carry each constituent brand, for instance to pass it to functions expecting either `Int` or `Positive`. `Brand.Brand.FromConstructor` derives the combined type. `Brand.Branded<A, "Key">` is shorthand for `A & Brand.Brand<"Key">`.

```ts
import { Brand, Schema } from "effect"

type Int = Brand.Branded<number, "Int">
const Int = Brand.check<Int>(Schema.isInt())

type Positive = Brand.Branded<number, "Positive">
const Positive = Brand.make<Positive>((n) => n > 0 || `Expected ${n} to be positive`)

const ShareCount = Brand.all(Int, Positive)
type ShareCount = Brand.Brand.FromConstructor<typeof ShareCount> // number & Brand<"Int"> & Brand<"Positive">

const granted: ShareCount = ShareCount(5_000)
const rejected = ShareCount.result(-1.5) // Result.fail(BrandError) with both issues
ShareCount.option(-1.5)                  // Option.none() — no diagnostics

// Schema.fromBrand takes one constructor with one matching brand key at a time.
const ShareCountSchema = Schema.Number.pipe(
  Schema.fromBrand("Int", Int),
  Schema.fromBrand("Positive", Positive)
)
const decoded: ShareCount = Schema.decodeUnknownSync(ShareCountSchema)(5_000)
```

`Brand.BrandError` wraps a `SchemaIssue` and does **not** extend JavaScript's `Error`. Branch on `_tag` or use `.result`. Checks accumulate issues unless a failed check is marked to abort. `Schema.brand("EmployeeId")` adds a brand without checks; `Schema.fromBrand` imports the constructor's checks. Passing the combined `ShareCount` constructor to `fromBrand` is a type error: it has two brand keys, neither named `"ShareCount"`.

**Reach for it when** two values have the same runtime representation but should not be interchangeable, such as employee and department IDs.

Official guides: [Branded Types](https://effect.website/docs/v4/code-style/branded-types) (its illustrative `Brand` declaration uses a symbol key; brand keys are strings), [Schema branded types](https://effect.website/docs/v4/schema/advanced-usage).

## Optic

`effect/Optic` — stable

Composable, typed lenses and prisms for reading and immutably updating nested data. An optic describes a path into a data structure; compose paths then call `.get`, `.replace`, or `.modify`.

**Mental model.** Four optic types: `Optional` (may fail to focus) is the base; `Lens` (always-present field focus) and `Prism` (optional branch focus) are independent specializations of it; `Iso` (lossless bijection) is both a `Lens` and a `Prism`. Compose left-to-right via method chaining from `Optic.id<S>()`. `modify` returns a function `(s: S) => S` — call the result with the data.

```ts
import { Optic } from "effect"

type CompensationPlan = {
  readonly employeeId: string
  readonly base: { readonly annual: number; readonly currency: string }
  readonly equity: { readonly shares: number; readonly vestingMonths: number }
}

// Build a lens to a nested field
const annualBase = Optic.id<CompensationPlan>().key("base").key("annual")

const plan: CompensationPlan = {
  employeeId: "emp-001",
  base:   { annual: 120_000, currency: "USD" },
  equity: { shares: 5_000, vestingMonths: 48 },
}

annualBase.get(plan)                            // 120_000
annualBase.replace(130_000, plan)               // new plan with base.annual = 130_000

// modify returns a function — apply it to the data
const applyMerit = annualBase.modify((salary) => Math.round(salary * 1.04))
applyMerit(plan)                                // plan with base.annual = 124_800

// Deep-update equity shares with a 10% refresh grant
const equityShares = Optic.id<CompensationPlan>().key("equity").key("shares")
equityShares.modify((shares) => shares + Math.round(shares * 0.10))(plan)
// plan with equity.shares = 5_500
```

**Update or create?** A `Prism` can fail to **read** the current branch but can **build** that branch from a new value. `modify` reads first, so a miss leaves the source alone. `set`, `replace`, and `replaceResult` on a prism need no existing match. An `Optional` can fail on replacement too: use `replaceResult` to see the issue instead of silently keeping the source.

```ts
import { Optic, Option, Schema } from "effect"

// Focus into Option — e.g. an optional managerId
const inner = Optic.id<Option.Option<string>>().compose(Optic.some())
inner.getResult(Option.some("mgr-007"))   // Result.succeed("mgr-007")
inner.getResult(Option.none())            // Result.fail(...)
inner.modify((id) => id.toUpperCase())(Option.none()) // Option.none()
inner.replaceResult("mgr-007", Option.none())         // Result.succeed(Option.some("mgr-007"))

// A check restricts reads. It does not validate the new value on set.
const positiveSalary = Optic.id<number>().compose(
  Optic.fromChecks(Schema.isGreaterThan(0))
)
positiveSalary.getResult(-1) // Result.fail(...)
positiveSalary.set(-1)       // -1 — validate replacements separately
```

**Traversals** focus on all elements of a collection at once using `.forEach`:

```ts
import { Optic, Schema } from "effect"

type OrgChart = { readonly departments: ReadonlyArray<{ readonly headcount: number }> }

// Traversal over all department headcounts greater than 0
const positiveHeadcounts = Optic.id<OrgChart>()
  .key("departments")
  .forEach((dept) => dept.key("headcount").check(Schema.isGreaterThan(0)))

// Apply a function to every matching element
const scaled = positiveHeadcounts.modifyAll((n) => Math.ceil(n * 1.1))(org)
```

> **Note:** Built-in key updates copy only the objects and arrays along the path and reuse unrelated branches by reference. Cloning a class instance this way can throw; supply a custom `Optic.makeLens` if reconstruction needs a constructor.

`notUndefined()` preserves optionality: called on an `Optional` it returns another `Optional`, while on a `Prism` it returns a `Prism`. Replacement through composed `Iso`/`Prism` optics writes without first reading the old focus, so setters do not unexpectedly fail merely because the getter cannot currently focus. Treat the optic as the public abstraction; its internal representation is not an API.

**Standalone functions.** Every read and update is also exported as a dual function that takes the optic as an argument, which reads better in a `pipe` and lets one helper accept any optic: `Optic.get` (needs a `Lens`), `Optic.getResult`, `Optic.replace`, `Optic.replaceResult`, `Optic.modify`, `Optic.set` (needs a `Prism`), `Optic.getAll`, and `Optic.modifyAll` (need a `Traversal`). Note the argument order: the standalone `Optic.replace(source, optic, value)` is data-first, while the method is `optic.replace(value, source)`.

**Narrowing the focus.** `.pick([...])` and `.omit([...])` focus on a sub-struct, and `.optionalKey("k")` focuses on a key whose removal is expressed by writing `undefined`. Replacement through them is exact: an optional field left out of a `pick` / `omit` replacement is deleted from the source rather than kept, and `optionalKey` on a tuple index splices the element out.

```ts
import { Optic, pipe } from "effect"

type CompensationPlan = {
  readonly employeeId: string
  readonly base: { readonly annual: number; readonly currency: string }
  readonly bonus?: number
}

const plan: CompensationPlan = {
  employeeId: "emp-001",
  base: { annual: 120_000, currency: "USD" },
  bonus: 5_000
}

const annualBase = Optic.id<CompensationPlan>().key("base").key("annual")
const bonus = Optic.id<CompensationPlan>().optionalKey("bonus")

Optic.get(plan, annualBase) // 120_000

// Data-last form composes in a pipeline; writing `undefined` removes the optional key
const nextCycle = pipe(
  plan,
  Optic.modify(annualBase, (salary) => Math.round(salary * 1.04)),
  Optic.replace(bonus, undefined)
)
// { employeeId: "emp-001", base: { annual: 124800, currency: "USD" } }
```

**Reach for it when** several readers and writers share a nested path. For a one-off shallow edit use [Struct](./data-structures#struct).

## Predicate

`effect/Predicate` — stable

`Predicate<A>` answers yes or no. `Refinement<A, B extends A>` also narrows the input type. Use `Predicate.and` when both checks take the same input and `Predicate.compose` when the second needs the type established by the first.

`Predicate.isNumber` accepts `NaN` and infinities. `Predicate.hasProperty` includes inherited keys. `Predicate.Struct` reads the specified fields directly: it expects an object, not arbitrary `unknown`. Narrow first or use [Schema](./schema#schema) for validation with error details.

```ts
import { Predicate } from "effect"

// Primitives
Predicate.isString("hello")    // true
Predicate.isNumber(42)         // true
Predicate.isNullish(null)      // true
Predicate.isNullish(undefined) // true
Predicate.isNotUndefined(0)    // true
Predicate.isTagged("Exceeds")({ _tag: "Exceeds", percentileRank: 95 })  // true

type Review = { _tag: "Exceeds" | "Meets" | "Below"; level: number }
const isMeritEligible = Predicate.and(
  (e: Review) => e._tag !== "Below",
  (e: Review) => e.level >= 2
)
isMeritEligible({ _tag: "Meets", level: 2 }) // true

// Combinators
const isStringOrNumber  = Predicate.or(Predicate.isString, Predicate.isNumber)
const isNotNull         = Predicate.not(Predicate.isNull)

// Struct predicate: every field must pass — validate a RaiseRecommendation shape
const isRaiseRecommendation = Predicate.Struct({
  employeeId: Predicate.isString,
  amount:     Predicate.isNumber,
})

// The second check only sees strings
const isNonEmptyString = Predicate.compose(Predicate.isString, (s) => s.length > 0)

// hasProperty type-safe property check
Predicate.hasProperty({ level: 3 }, "level")  // true

// Logical shortcuts
Predicate.every([Predicate.isString, (s: string) => s.length > 3])
Predicate.some([Predicate.isNull, Predicate.isUndefined])
```

Key APIs: isString, isNumber, isBoolean, isBigInt, isSymbol, isUndefined, isNull, isNullish, isObject, isFunction, isIterable, isDate, isError, isTagged, hasProperty, isTupleOf, and, or, not, xor, implies, compose

**Reach for it when** filtering or narrowing in memory and you don't need to explain a rejection.

## BigDecimal

`effect/BigDecimal` — stable

`BigDecimal` represents `value / 10^scale` with a `bigint` significand and a safe-integer scale. Parse `"0.1"` and `"0.2"` separately and their sum is exactly `0.3`. Converting the JavaScript expression `0.1 + 0.2` afterward preserves the error already introduced.

Addition and multiplication are exact within the scale limits below. Division uses precision 100 and rounds the last digit if a remainder remains. This is **not** 100 decimal places, nor a guarantee of exact division. Use [Rational](#rational) if the quotient must stay exact until a final rounding decision.

```ts
import { BigDecimal } from "effect"

// ── Merit increase calculation ────────────────────────────────────────────────
// Base salary $120,000.00 × 4% merit raise
const baseSalary  = BigDecimal.fromStringUnsafe("120000.00")
const meritRate   = BigDecimal.fromStringUnsafe("0.04")

const increase    = BigDecimal.multiply(baseSalary, meritRate)  // 4800 (value 48000000n, scale 4)
const newSalary   = BigDecimal.sum(baseSalary, increase)        // 124800 (still scale 4)

BigDecimal.format(newSalary)           // "124800" — format normalizes, so trailing zeros are dropped
// Round to nearest dollar using the options object
BigDecimal.round(newSalary, { scale: 0, mode: "half-from-zero" })
// => BigDecimal representing 124800

// ── Equity grant value ────────────────────────────────────────────────────────
// 5,000 RSUs at current price $48.75 each
const sharePrice = BigDecimal.fromStringUnsafe("48.75")
const grantShares = BigDecimal.fromBigInt(5000n)

const grantValue = BigDecimal.multiply(sharePrice, grantShares)  // 243750 (scale 2)
BigDecimal.format(grantValue)  // "243750"

// ── Comparison ────────────────────────────────────────────────────────────────
// Is the proposed salary above the band minimum?
BigDecimal.isGreaterThan(
  BigDecimal.fromStringUnsafe("124800"),   // proposed
  BigDecimal.fromStringUnsafe("115000")    // band min
) // true

BigDecimal.equals(
  BigDecimal.fromStringUnsafe("124800.00"),
  BigDecimal.fromStringUnsafe("124800.000")
) // true — comparison ignores scale, so trailing zeros do not matter

// Safe division returns Option
const perShare = BigDecimal.divide(
  BigDecimal.fromStringUnsafe("243750"),
  BigDecimal.fromStringUnsafe("5000")
) // Option<BigDecimal> → Option.some(48.75)
```

**Rounding modes** are lowercase kebab strings: `"ceil"`, `"floor"`, `"to-zero"`, `"from-zero"`, `"half-ceil"`, `"half-floor"`, `"half-to-zero"`, `"half-from-zero"` (default), `"half-even"` (banker's), `"half-odd"`. Use `BigDecimal.round(value, { scale, mode })`.

**Order and Equivalence** are both exported — plug into `Array.sort` or collection APIs directly. Both compare by numeric value regardless of scale (`1.05` at scale 2 equals `1.050` at scale 3, under `BigDecimal.equals` and `Equal.equals` alike), and they share a comparator that aligns ordinary scale differences cheaply and never materialises the zeros of a huge one.

**Choosing a constructor.**

| Source | Constructor | Notes |
| --- | --- | --- |
| Integer minor units (cents, basis points) | `BigDecimal.make(12_345n, 2)` | Exact; `value / 10^scale`. A scale that is not a safe integer throws `RangeError`; a negative scale is allowed and multiplies (`make(12n, -2)` is `1200`) |
| Untrusted text | `BigDecimal.fromString(text)` | `"12,5"` and `" "` give `Option.none()`, but `""` parses as **zero**. Reject empty fields first if missing and zero differ |
| A literal you control | `BigDecimal.fromStringUnsafe("0.04")` | Throws on malformed input |
| A `bigint` | `BigDecimal.fromBigInt(5000n)` | Scale 0 |
| A `number` | `BigDecimal.fromNumber(n)` / `fromNumberUnsafe(n)` | `Option` / throws for `NaN` and infinities. The float may already be imprecise — prefer text or minor units for money |

**Rescale, round, or display?** For nonzero operands, multiplication adds scales and addition keeps the larger one. Adding zero can return the other operand unchanged; a zero product has scale zero. Do not infer a currency's minor units from a computed scale.

- `scale(x, 2)` forces scale 2, truncating toward zero if necessary. `round(x, { scale: 2 })` rounds instead and leaves values already at or below scale 2 unchanged.
- `normalize` removes trailing zeros. `format` normalizes and never pads: `123.50` prints as `"123.5"`. It switches to scientific notation when the **absolute** normalized scale reaches 16. Format `1 / 3` directly and you get `3.333…e-1`; round to scale 4 first and you get `"0.3333"`.

```ts
import { BigDecimal } from "effect"

const gross = BigDecimal.make(12_345n, 2)                        // 123.45, exactly
const parsed = BigDecimal.fromString("12,5")                     // Option.none() — untrusted text
const product = BigDecimal.multiply(gross, BigDecimal.make(40n, 1))
// 123.45 × 4.0: value 493800n, scale 3

const normalized = BigDecimal.normalize(product)                 // value 4938n, scale 1
const label = BigDecimal.format(product)                         // "493.8" — not "493.80"

const sameNumber = BigDecimal.equals(BigDecimal.make(105n, 2), BigDecimal.make(1050n, 3)) // true
const price = BigDecimal.fromStringUnsafe("1.239")
BigDecimal.format(BigDecimal.scale(price, 2))            // "1.23"
BigDecimal.format(BigDecimal.round(price, { scale: 2 })) // "1.24"

const tie = BigDecimal.fromStringUnsafe("-2.5")
BigDecimal.format(BigDecimal.round(tie))                        // "-3" (default scale 0, half-from-zero)
BigDecimal.format(BigDecimal.round(tie, { mode: "half-even" })) // "-2"
```

**Scale limits.** `fromString`, `fromStringUnsafe`, `Schema.BigDecimal`'s JSON codec, and `Schema.BigDecimalFromString` share the parser, including the empty-string rule. The scale must fit ±10,000 before and after dropping trailing zeros: `"1e-10000"` parses, `"1e-10001"` does not. This does not bound the length of the significand. Limit input length separately.

`make` and repeated multiplication can create wider scales. A computed scale must still be a safe integer, even after `normalize` removes zeros. Operations that align scales (`sum`, `subtract`, `remainder`, `scale`, or rounding to a much smaller scale) throw `RangeError` if alignment needs more than 20,000 digits. Even an `Option` result doesn't catch this. `BigDecimal.Order` and `BigDecimal.Equivalence` compare across larger gaps without that alignment.

Key APIs: make / fromString / fromStringUnsafe / fromBigInt / fromNumber / fromNumberUnsafe, sum / subtract / multiply / divide / divideUnsafe / remainder / remainderUnsafe, negate / abs / sign, round / truncate / ceil / floor / scale / normalize, min / max / clamp / between, isLessThan / isLessThanOrEqualTo / isGreaterThan / isGreaterThanOrEqualTo, isZero / isPositive / isNegative / isInteger, equals / Order / Equivalence, format / toExponential / toNumberUnsafe

`remainder` follows the `divide` rule: the safe form returns `Option.none()` for a zero divisor and the `Unsafe` form throws. `clamp` and `between` take `{ minimum, maximum }`.

**Reach for it when** the input and rounding policy are decimal, for example a rate applied to an invoice subtotal.

Official guide: [BigDecimal](https://effect.website/docs/v4/data-types/bigdecimal) (its `unsafeFromString` / `unsafeFromNumber` headings are stale names; use `fromStringUnsafe` / `fromNumberUnsafe` or the safe `fromNumber`).

## Rational

`effect/Rational` — unstable

An exact fraction: a `bigint` `numerator` and a positive `bigint` `denominator`, always reduced to lowest terms (zero is `0/1`). Where [BigDecimal](#bigdecimal) rounds a non-terminating quotient such as one third, `Rational` keeps it exact through any number of `sum`, `multiply`, `divide`, and `pow` steps. Use `BigDecimal` for decimal quantities such as money, and `Rational` for ratios that must stay exact until an explicit conversion: allocation shares, unit-conversion factors, probabilities, compounding rates.

Canonical form makes `2/4` and `1/2` equal under `Equal.equals`, `Rational.equals`, and `Rational.Equivalence`. `make`, `fromNumber`, `fromString`, `divide`, and `pow` return `Option.none()` for a zero denominator, non-finite input, malformed text, zero divisor, or zero raised to a negative power, respectively. The `Unsafe` counterparts throw.

**Exact root or integer approximation?** `Rational.nthRoot` gives `Some(2/3)` for the cube root of `8/27`, but `None` for the square root of `2`. [BigInt.nthRoot](#bigint) truncates instead. Even the `Option` variants throw `RangeError` for invalid parameters: `pow` requires a safe-integer exponent and `nthRoot` a positive safe-integer degree. `toBigDecimal` also requires a safe-integer scale.

```ts
import { BigDecimal, Option, Rational } from "effect"

// Split a bonus pool three ways without losing the remainder to rounding.
const third = Rational.makeUnsafe(1n, 3n)
const shares = Rational.sumAll([third, third, third])
Rational.format(shares) // "1/1": exactly the whole pool

// Decimal text converts exactly; a JavaScript number keeps its binary error.
Rational.format(Rational.fromBigDecimal(BigDecimal.fromStringUnsafe("0.1"))) // "1/10"
Rational.fromNumber(0.1) // Option.some(3602879701896397/36028797018963968)

// Leave the exact world only at an explicit, rounded boundary.
const perShare = Rational.toBigDecimal(Rational.makeUnsafe(2n, 3n), { scale: 4 }) // 0.6667
const roundedDown = Rational.toBigDecimal(Rational.makeUnsafe(2n, 3n), { scale: 4, mode: "floor" }) // 0.6666
Rational.toNumberUnsafe(third) // 0.3333333333333333

// Safe division: a zero divisor is Option.none(), not an exception.
Rational.divide(third, Rational.fromBigInt(0n)) // Option.none()
Rational.fromString("-4/-6").pipe(Option.map(Rational.format)) // Option.some("2/3")

const _ = [perShare, roundedDown]
```

**Conversions.** `fromString` accepts an integer or two integers separated by `/`, each with an optional sign. No whitespace, decimal point, or exponent. `format` always writes a fraction, even `3/1`. For decimal text parse with `BigDecimal.fromString`, then use `Rational.fromBigDecimal`. `toBigDecimal(r, { scale, mode? })` uses the modes of `BigDecimal.round`, defaulting to `"half-from-zero"`. `toNumberUnsafe` rounds to the nearest double and can overflow to either infinity.

**At the boundary.** `Schema.Rational` validates `Rational` values, and its JSON codec writes the canonical `"numerator/denominator"` string; `Schema.RationalFromString` decodes that text grammar from a string field and rejects a zero denominator. A persisted [schema representation](./schema-tooling#schemarepresentation) containing `Schema.Rational` needs `SchemaRepresentation.RationalReviver` passed to `fromRepresentation`.

Key APIs: make / makeUnsafe / fromBigInt / fromBigDecimal / fromNumber / fromNumberUnsafe / fromString / fromStringUnsafe, sum / sumAll / subtract / multiply / multiplyAll / divide / divideUnsafe / pow / powUnsafe / nthRoot / nthRootUnsafe, negate / abs / sign, equals / Order / Equivalence, isLessThan / isLessThanOrEqualTo / isGreaterThan / isGreaterThanOrEqualTo / between / clamp / min / max, isZero / isPositive / isNegative / isInteger, format / toBigDecimal / toNumberUnsafe

> **Warning:** A chain of unrelated ratios can produce very large bigints. Bound untrusted inputs, exponents, and conversion scales. A safe integer can still request an impractically large power of ten.

**Reach for it when** a fraction must remain exact across intermediate steps, not just print with a chosen number of decimal places.

## ByteSize

`effect/ByteSize` — unstable

`ByteSize` is a branded `bigint` counting whole, non-negative bytes. Decimal units use powers of 1,000 (`kB`, `MB`, `GB`); binary units use powers of 1,024 (`KiB`, `MiB`, `GiB`). Look for it in `FileSystem.File.Info.size`, HTTP body limits, and `Config.ByteSize`.

- **In code:** `ByteSize.Input` (used by `fromInput` and `Stream.limitBytes`) accepts a `ByteSize`, `bigint`, `number`, or a literal like `"64 KiB"`, `"64KiB"`, or `"10 megabytes"`. Literals require an unsigned decimal integer without leading zeros and at most one space before the unit. Numeric inputs are checked at runtime.
- **External text:** `fromString` returns `Option`; `fromStringUnsafe` throws. Both accept surrounding whitespace and decimal fractions that resolve to whole bytes. Units are case-sensitive: `kB` is valid, `KB` is not.

```ts
import { ByteSize, Config, Option } from "effect"

// ── Constructors name their unit family ──────────────────────────────────────
const uploadLimit = ByteSize.mebibytes(25) // 25 × 1024²
const diskQuota = ByteSize.gigabytes(500)  // 500 × 1000³

// ── Typed input: string literals are checked at compile time ─────────────────
ByteSize.fromInput("64 KiB")  // Option.some(65536n)
ByteSize.fromInput(-1)        // Option.none() — numbers are checked at runtime
// ByteSize.fromInput("1.5 KiB") does not compile: literals need a whole quantity

// ── External text: fromString (Option) or the throwing fromStringUnsafe ──────
const quotaFromAdminForm: string = " 1.5 GiB "
ByteSize.fromString(quotaFromAdminForm) // Option<ByteSize>
ByteSize.fromString("1.5 KiB")          // Option.some(1536n) — fractions allowed
ByteSize.fromString("1.5 B")            // Option.none() — not an integral byte count

// ── Exact arithmetic; scalar operations are partial, so they return Option ───
const perReviewer = ByteSize.divide(diskQuota, 40)          // Option<ByteSize>, remainder discarded
const doubled = ByteSize.times(uploadLimit, 2)              // Option<ByteSize>
const total = ByteSize.sum(uploadLimit, ByteSize.bytes(512))

// ── Comparison: use the module, not `>` on the brand ─────────────────────────
ByteSize.isGreaterThan(total, uploadLimit)                  // true
ByteSize.clamp(total, { minimum: ByteSize.zero, maximum: uploadLimit })

// ── Presentation ─────────────────────────────────────────────────────────────
ByteSize.format(uploadLimit)                                 // "25 MiB"    (binary units by default)
ByteSize.format(uploadLimit, { system: "decimal" })          // "26.21 MB"  (precision defaults to 2)
ByteSize.format(uploadLimit, { unit: "KiB", precision: 0 })  // "25600 KiB"
ByteSize.toUnit(uploadLimit, "MiB")                          // 25 — an approximate `number`

// ── Configuration: accept "25 MiB" (or "1.5 GiB") from the environment ────────
const maxUpload = Config.ByteSize("MAX_UPLOAD").pipe(Config.withDefault(uploadLimit))

const _ = [perReviewer, doubled, Option.isSome(perReviewer), maxUpload]
```

**Choose the input type by the resulting byte count.** A `number` quantity must yield a non-negative safe integer **in bytes**. `ByteSize.megabytes(2.01)` is 2,010,000 bytes, but `ByteSize.kilobytes(0.0005)` and `ByteSize.exbibytes(9)` throw. Unit constructors also take non-negative `bigint`s: `ByteSize.exbibytes(9n)` works. `toNumber` gives `None` outside the safe range; `toNumberUnsafe` throws.

`subtract` gives `None` on underflow. `times` needs a non-negative integer and `divide` a positive integer; both reject unsafe `number` scalars with `None`. `Order`, `Equivalence`, `ReducerSum`, `CombinerMin`, and `CombinerMax` work on exact counts.

**Display or persistence?** `format` rounds for display (ties up, precision 0–20). `Schema.ByteSizeFromString` decodes unit-bearing strings and encodes the exact count: `"1.5 KiB"` becomes `"1536 bytes"`. Use `Schema.ByteSize` for a size value and `toBigInt` for the raw count.

**Reach for it when** a quota, file size, or buffer limit needs explicit units and an exact byte count.

## Differ

`effect/Differ` — stable

`Differ<T, Patch>` is an interface, not a diff algorithm. You decide what a patch means. Applying `empty` should do nothing. Applying `combine(first, second)` should give the same result as applying `first` and then `second`; that doesn't imply you can swap them.

```ts
import type { Differ } from "effect"

// Example: track incremental changes to a merit budget pool (in cents)
const BudgetDiffer: Differ.Differ<number, number> = {
  empty: 0,
  diff:    (oldVal, newVal) => newVal - oldVal,
  combine: (a, b)           => a + b,
  patch:   (oldVal, delta)  => oldVal + delta
}

const delta1   = BudgetDiffer.diff(500_000, 450_000)  // -50_000 (first department draw)
const delta2   = BudgetDiffer.diff(450_000, 380_000)  // -70_000 (second department draw)
const combined = BudgetDiffer.combine(delta1, delta2)  // -120_000
BudgetDiffer.patch(500_000, combined)                  // 380_000 remaining
```

**Reach for it when** you can combine and replay domain changes without carrying every intermediate state. For a human-readable list of edits, use [TextDiff](#textdiff).

## TextDiff

`effect/TextDiff` — experimental

Compare arrays with `diff(before, after)` (uses `Equal.equals`) or `diffWith(isEquivalent)`. Compare strings with `lines` to keep line endings visible, or `codePoints` to avoid splitting a surrogate pair. Each returns runs of `Equal`, `Delete`, and `Insert`; `invert` swaps insertions and deletions.

**What does replay check?** Both functions return `Result`, but `applyText` checks that the consumed text matches and `apply` checks only the number of items consumed. An array of the right length can pass even with the wrong contents. `Equal` runs keep the original array items: comparing employees by ID alone won't replay a name change.

For line scripts, `unified` produces a `diff -u` string. `hunks` gives you the data to render a review screen (`beforeStart`, `beforeLines`, `afterStart`, `afterLines`, `lines`). Both default to three lines of context. With `{ inline: true }`, paired changed lines also carry UTF-16 `ranges`; set `inlineMaxEdits` to bound that additional diff.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { TextDiff } from "effect"

const before = "level: 3\nband: B\n"
const after = "level: 4\nband: B\n"

const edits = TextDiff.lines(before, after)
// [{ _tag: "Delete", items: ["level: 3\n"] }, { _tag: "Insert", items: ["level: 4\n"] }, { _tag: "Equal", items: ["band: B\n"] }]

TextDiff.unified(edits, { fromFile: "before.yaml", toFile: "after.yaml" })
// "--- before.yaml\n+++ after.yaml\n@@ -1,2 +1,2 @@\n-level: 3\n+level: 4\n band: B\n"

TextDiff.applyText(before, edits)                  // Result.succeed(after)
TextDiff.applyText(after, TextDiff.invert(edits))  // Result.succeed(before)
```

> **Warning:** The linear-space Myers algorithm can take quadratic time on unrelated inputs. Pass `maxEdits` for large or untrusted inputs; past the cap the script stays valid but may no longer be minimal.

**Reach for it when** a reader needs to see which lines or list items changed.

## SemVer

`effect/SemVer` — unstable

`SemVer.parse(text)` returns `Result<SemVer, SemVerError>` and requires a full [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) version: no `"1.2"` or `v` prefix. Use `fromInput` for a `Result` from components, a string, or an existing version. `make(components)` and `parseUnsafe(text)` throw on invalid input. `format` prints the canonical string.

**Same precedence or same build?** `SemVer.Order` sorts a pre-release before its release and ignores build metadata. `1.0.0+a` and `1.0.0+b` compare as `0` and `difference` gives `None`, but `Equal.equals` and hashing include the build, so a `HashSet` keeps both. `release` removes **both** pre-release and build identifiers; `bump` changes the version according to a release type.

```ts
import { Result, SemVer } from "effect"

const current = SemVer.parseUnsafe("1.4.2-rc.1+build.7")
SemVer.isPrerelease(current)              // true
SemVer.format(SemVer.release(current))    // "1.4.2"

const stable = SemVer.parseUnsafe("1.4.2")
SemVer.format(SemVer.bump(stable, "minor"))          // "1.5.0"
SemVer.format(SemVer.bump(stable, "premajor", "rc")) // "2.0.0-rc.0"
SemVer.difference(stable, SemVer.parseUnsafe("1.5.0")) // Option.some("minor")

Result.isFailure(SemVer.parse("v1.2.3")) // true — no `v` prefix, no partial versions
```

`Schema.SemVer` validates `SemVer` values and `Schema.SemVerFromString` decodes the version string form, for config, manifests, and API payloads.

**Reach for it when** comparing or incrementing concrete versions, not selecting candidates against a constraint.

## SemVerRange

`effect/SemVerRange` — unstable

`SemVerRange.parse(text)` returns `Result<SemVerRange, SemVerError>` for npm-style comparators, `^`, `~`, `x`/`*` wildcards, hyphen ranges (`1.2.3 - 2.3.4`), and `||` alternatives. Blank text means `any`, not a parse error. To build a range directly use `exact`, `caret`, `tilde`, `greaterThan`, `lessThanOrEqualTo`, or `between({ minimum, maximum })`.

`matches` tests one version. `maxSatisfying` and `minSatisfying` choose the first candidate at the winning precedence, returning `None` if the input is empty or nothing matches. All three **throw** `SemVerError` on an invalid candidate. Parse untrusted versions separately with `SemVer.fromInput`.

```ts
import { Option, SemVer, SemVerRange } from "effect"

const supported = SemVerRange.parseUnsafe("^1.4.0")

SemVerRange.matches(supported, "1.9.3")      // true
SemVerRange.matches(supported, "2.0.0")      // false
SemVerRange.matches(supported, "1.5.0-rc.1") // false — pre-releases need opting in

SemVerRange.maxSatisfying(supported, ["1.4.0", "1.6.1", "2.0.0", "1.7.0-rc.1"]).pipe(
  Option.map(SemVer.format)
) // Option.some("1.6.1")
```

Pre-releases follow node-semver: a pre-release version matches only a comparator set that names a pre-release of the same `major.minor.patch`, unless `{ includePrerelease: true }` is passed. One deliberate difference: `||` alternatives always form a union, so a `*` alternative does not discard pre-releases another alternative admits. `Schema.SemVerRange` and `Schema.SemVerRangeFromString` cover the schema side.

**Reach for it when** selecting a compatible version, not just the greatest one.

## Newtype

`effect/Newtype` — unstable

Unlike a [Brand](#brand), `Newtype` is **not assignable to the underlying type**. Both have the same runtime representation. `Newtype.makeIso` gives you a reversible conversion without validation: `.set` wraps, `.get` or `Newtype.value` unwraps. You can reuse the underlying `Equivalence`, `Order`, `Combiner`, and `Reducer`.

```ts
import { Newtype, Equivalence, Order } from "effect"

// Distinguish salary dollars from equity dollars at the type level
interface SalaryUSD extends Newtype.Newtype<"SalaryUSD", number> {}
const salaryIso = Newtype.makeIso<SalaryUSD>()

const base: SalaryUSD = salaryIso.set(120_000)
salaryIso.get(base)            // 120_000 (the plain number)
Math.round(Newtype.value(base)) // Math.round(base) would be a type error

// Lift Order and Equivalence for the underlying number
const SalaryOrder = Newtype.makeOrder<SalaryUSD>(Order.Number)
const SalaryEq    = Newtype.makeEquivalence<SalaryUSD>(Equivalence.Number)
```

**Reach for it when** even passing a unit-tagged value to an ordinary numeric function should require an explicit conversion.

## Function

`effect/Function` — stable

`pipe` transforms a value now. `flow` builds a function you can call later: only the first function receives the original arguments, then each step receives the previous result. Import both directly from `"effect"`.

```ts
import { pipe, flow, Function as F } from "effect"

// pipe: pass a value through a left-to-right pipeline
// Apply a merit raise and round to nearest dollar
const applyMerit = (base: number, rate: number) => pipe(
  base,
  (salary) => salary * (1 + rate),
  (raised) => Math.round(raised)
)
applyMerit(120_000, 0.04)  // 124_800

// flow: compose functions into a new function (no initial value)
const formatSalary = flow(
  (cents: number) => cents / 100,
  (dollars) => `$${dollars.toLocaleString("en-US")}`
)
formatSalary(12_480_000)  // "$124,800"

// identity / constant
F.identity(42)           // 42
F.constant(true)()       // true
F.constNull()            // null
F.constUndefined()       // undefined

// flip: swap the first two arguments of a function
const sub = (a: number) => (b: number) => a - b
F.flip(sub)(5_000)(120_000)   // 120_000 - 5_000 = 115_000

// compose: left-to-right function composition
// First extract level (string -> number), then format it
const formatLevel = F.compose(
  (s: string) => parseInt(s, 10),   // applied first
  (n: number) => `Level ${n}`       // applied second
)
formatLevel("3")  // "Level 3"

// dual: makes a function work data-first OR data-last (pipeable)
// — used extensively inside Effect to build the pipe-friendly API

// memoize: WeakMap-based memoization for object-keyed functions.
// memoizeIdempotent also caches the computed output as a fixed point.
type Normalized = { readonly name: string }
const normalize = F.memoizeIdempotent<Normalized>((person) => ({
  name: person.name.trim()
}))
const normalized = normalize({ name: "  Ada  " })
normalize(normalized) === normalized // true: the output is cached as its own result
```

Use `memoizeIdempotent` only when applying the original transformation again to its output would be observably idempotent; otherwise caching the output as a fixed point changes behavior.

Both memoizers are identity-based `WeakMap` caches, so structurally equal objects are different keys and mutating a key does not invalidate its cached value. `memoize` cannot return `undefined`: that value is reserved internally to mean “cache miss” (return `null` or another sentinel if absence is a legitimate result).

**Adding your own operator.** Standalone functions don't require patching a prototype, and bundlers can often drop unused exports. `dual(arity, body)` gives one implementation two call shapes: `Array.map(xs, f)` data-first for a single call, or `Array.map(f)` data-last inside `pipe`.

```ts
import { Function as F, pipe } from "effect"

// `dual(2, ...)`: two arguments means data-first, one argument returns the pipeable form
const applyMerit: {
  (rate: number): (salary: number) => number
  (salary: number, rate: number): number
} = F.dual(2, (salary: number, rate: number): number => Math.round(salary * (1 + rate)))

applyMerit(120_000, 0.04)             // 124_800
pipe(120_000, applyMerit(0.04))       // 124_800
```

**Reach for it when** composing synchronous transformations or building a pipe-friendly operator of your own.

Official guides: [Building Pipelines](https://effect.website/docs/v4/getting-started/building-pipelines) (it states that `Option` and `Result` can be yielded inside `Effect.gen`; they cannot — convert with `Effect.fromOption` / `Effect.fromResult`), [Dual APIs](https://effect.website/docs/v4/code-style/dual).

## Number

`effect/Number` — stable

`Number.parse` returns `None` for blank or malformed text, but `"NaN"`, `"Infinity"`, and `"-Infinity"` all parse. Filter the result with `globalThis.Number.isFinite` if the input must be finite. `divide` gives `None` for a zero divisor, `divideUnsafe` throws `RangeError`, and `remainder` gives `NaN`.

`Number.round(value, precision)` scales the float and calls `Math.round`: exact ties go toward positive infinity, not away from zero. Use [BigDecimal](#bigdecimal) for decimal rounding rules. Empty folds with `ReducerSum`, `ReducerMultiply`, `ReducerMin`, and `ReducerMax` give `0`, `1`, `Infinity`, and `-Infinity`, respectively.

For positive integer capacities, `nextPow2` returns a power of two at least as large as the input, with a minimum of two: `nextPow2(1)` gives `2` and `nextPow2(8)` gives `8`.

```ts
import { Number as N, Option, pipe } from "effect"

pipe(3, N.increment)          // 4
pipe(-1, N.sign)              // -1
N.sumAll([80_000, 95_000, 120_000])   // 295_000
N.parse("0.04")               // Option.some(0.04)
N.parse("NaN").pipe(Option.filter(Number.isFinite)) // Option.none()
N.round(-2.5, 0)              // -2
// Clamp a proposed salary to a comp band [min, max]
N.clamp({ minimum: 90_000, maximum: 160_000 })(185_000)  // 160_000
```

**Reach for it when** JavaScript number semantics fit and you want pipeable arithmetic, `Order`, `Equivalence`, or a ready-made reducer.

## String

`effect/String` — stable

`String.indexOf` and `lastIndexOf` give `None` on a miss instead of `-1`. Both accept an optional start `position`. `stripMargin` cleans multiline template literals, `hasNonWhitespace` distinguishes blank fields from actual text, and `camelCase`, `pascalCase`, and `constantCase` recognize Unicode letters, combining marks, and digits. The **unstable** `isWellFormed` and `toWellFormed` detect and replace unpaired UTF-16 surrogates with U+FFFD.

The helpers that take extra arguments — `replace`, `replaceAll`, `slice`, `substring`, `includes`, `startsWith`, `endsWith`, `indexOf`, `lastIndexOf`, `localeCompare`, `match`, `matchAll`, `padStart`, `padEnd`, `repeat` — are dual: `S.indexOf(self, "emp")` and `S.indexOf("emp")(self)` both work.

> **Migration:** `Array.prototype.map` passes the element, index, and array. Passing a dual function directly can select the wrong call shape. Use `counts.map((n) => S.repeat("*", n))` for strings or `counts.map((n) => S.repeat(n))` for reusable functions.

`snakeToCamel` and `snakeToPascal` drop a trailing underscore rather than throwing; an input made only of an even number of underscores becomes `""`. `noCase` returns `""` without invoking a custom `transform` when the input contains no words (such as `""` or `"---"`). These are case-conversion utilities, not identifier validators.

```ts
import { String as S, pipe } from "effect"

pipe("  eng-l3-nyc  ", S.trim, S.toUpperCase)    // "ENG-L3-NYC"
S.stripMargin(`
  |employeeId: emp-001
  |level: 3
`)
// "\nemployeeId: emp-001\nlevel: 3\n" — the newline after the opening backtick is kept

S.camelCase("merit_cycle")      // "meritCycle"
S.pascalCase("comp_band")       // "CompBand"
S.configCase("Payroll API URL") // "PAYROLL_API_URL"
S.indexOf("emp")("hris-emp-001")     // Option.some(5) — data-last
S.indexOf("hris-emp-001", "emp")     // Option.some(5) — data-first
S.lastIndexOf("emp-1/emp-2", "emp", 5) // Option.some(0) — search backward from position 5
S.hasNonWhitespace("   ")          // false
S.toWellFormed("ok\uD800")         // "ok\uFFFD"
S.camelCase("größe_limit")         // "größeLimit"
```

**Reach for it when** a search miss should compose as `Option` or you need to normalize text in a pipeline.

## Boolean

`effect/Boolean` — stable

`Boolean.match` calls only the selected handler. `and`, `or`, `not`, `xor`, `nand`, `nor`, `implies`, and `eqv` operate on already evaluated values. For short-circuiting an iterable use `every` or `some`. On empty input `every` is `true` and `some` is `false`, the same identities as `ReducerAnd` and `ReducerOr`.

```ts
import { Boolean as B, pipe } from "effect"

const isPromotionEligible = true
pipe(isPromotionEligible, B.not)  // false
B.match(isPromotionEligible, {
  onTrue:  () => "schedule promotion review",
  onFalse: () => "standard merit only"
})
B.every([true, true, false])       // false  — all departments approved?
B.ReducerAnd.combine(true, false)  // false
```

**Reach for it when** combining boolean results. If approval requires at least one vote, check the count as well as `every`.

## BigInt

`effect/BigInt` — stable

`BigInt.divide` truncates toward zero. For divisor `0n` it returns `None`, but `divideUnsafe` and `remainder` throw `RangeError`. `fromNumber` and `toNumber` return `None` outside the safe-integer domain. `fromString` rejects blanks and otherwise uses the native `BigInt` grammar, including hexadecimal.

`sqrt` and the **unstable** `nthRoot` return integer roots rounded toward zero. An even root of a negative number yields `None` (`sqrtUnsafe` and `nthRootUnsafe` throw). An invalid degree throws `RangeError` even with `nthRoot`: use a positive safe integer. See also `gcd`, `lcm`, `ReducerSum`, `ReducerMultiply`, `CombinerMax`, and `CombinerMin`.

```ts
import { BigInt as BI } from "effect"

// Share counts — large integers, safe as bigint
const totalGranted  = 50_000n
const totalVested   = 32_500n
const unvested      = BI.subtract(totalGranted, totalVested)  // 17_500n

BI.gcd(12n, 8n)               // 4n
BI.sqrt(10_000n)               // Option.some(100n)
BI.nthRoot(30n, 3)             // Option.some(3n) — rounded toward zero
BI.toNumber(totalGranted)      // Option.some(50000)
```

**Reach for it when** counts outgrow safe integers and discarding a fractional quotient is intentional. Use [Rational](#rational) to keep the fraction.

## Pipeable

`effect/Pipeable` — stable

The mixin that gives an object a `.pipe(...)` method, enabling `value.pipe(f, g, h)` fluent style. Many object-based Effect types implement this; primitive brands such as `ByteSize` are plain bigints and use module functions or `pipe(value, ...)`. Extend `Pipeable.Class` or mix in `Pipeable.Mixin(Base)` to add `.pipe` to your own types. `Pipeable.pipeArguments` is the internal dispatch used by the `.pipe` implementation.

```ts
import { Pipeable } from "effect"

class SalaryBand extends Pipeable.Class {
  readonly min: number
  readonly mid: number
  readonly max: number

  constructor(min: number, mid: number, max: number) {
    super()
    this.min = min
    this.mid = mid
    this.max = max
  }
}

new SalaryBand(90_000, 120_000, 150_000)
  .pipe((band) => band.max - band.min)  // 60_000 (band spread)
```

## Symbol

`effect/Symbol` — stable

Provides `Symbol.isSymbol` (type guard), consistent with `Predicate.isSymbol`. It does not re-export a constructor alias; use `globalThis.Symbol` to construct symbols when the imported namespace shadows the global name.

## RegExp

`effect/RegExp` — stable

`RegExp.escape` quotes metacharacters for a literal pattern like the one below. It does **not** escape `-` for a character class: `[a-z]` still means a range. The module also exports the global `RegExp` constructor and `isRegExp` type guard.

```ts
import { RegExp as RE } from "effect"

// Safely search for an employee ID that might contain regex metacharacters
const empId = "emp.001+special"
const pattern = new RE.RegExp(`^${RE.escape(empId)}$`)
// pattern: /^emp\.001\+special$/
```

## UndefinedOr

`effect/UndefinedOr` — stable

Use `map` or `match` for `A | undefined`. `getOrThrow` and `getOrThrowWith` turn absence into an exception. `liftThrowable` goes the other direction, losing the reason for the exception. It cannot distinguish a thrown error from a successful `undefined`.

**Should one missing amount invalidate a total?** `makeReducer(combiner)` ignores `undefined` and gives `undefined` for empty or all-missing input. `makeReducerFailFast(reducer)` stops at the first `undefined`, but gives the wrapped reducer's `initialValue` on empty input. For a sum of `[1, undefined, 2]`, that's `3` versus `undefined`.

```ts
import { UndefinedOr } from "effect"

// An employee's manager may or may not be set
const managerId: string | undefined = employee.managerId

UndefinedOr.map(managerId, (id) => `mgr:${id}`)   // string | undefined
UndefinedOr.getOrThrow(managerId)                   // string or throws
UndefinedOr.match(managerId, {
  onDefined:   (id) => `Reports to ${id}`,
  onUndefined: ()   => "No manager assigned (top-level)"
})
```

## Bytes

`effect/Bytes` — unstable

Small helpers for `Uint8Array`: `Bytes.concat(chunks)` joins chunks into one **new** array (it never aliases an input, even for zero or one chunk), `Bytes.Equivalence` compares byte by byte, and `Bytes.Order` sorts lexicographically by unsigned byte with a prefix before any longer sequence. Text and Base64/hex conversions stay in `TextEncoder`/`TextDecoder` and the `effect/encoding` modules below.

```ts
import { Array as Arr, Bytes } from "effect"

const frame = Bytes.concat([new Uint8Array([0x01, 0x02]), new Uint8Array([0x03])]) // Uint8Array [1, 2, 3]
Bytes.Equivalence(frame, new Uint8Array([1, 2, 3])) // true

const sorted = Arr.sort([new Uint8Array([1, 0]), new Uint8Array([1])], Bytes.Order) // [[1], [1, 0]]
```

> **Warning:** `Bytes.Equivalence` returns at the first differing byte, so it is not constant-time. Never compare MACs, tokens, or other secrets with it; use the verification operations in [Cryptography](../interfaces/cryptography).

## Base64

`effect/encoding/Base64` — stable

Import `Base64`, `Base64Url`, or `Hex` from `effect/encoding`. Each `encode` accepts a `Uint8Array` or string and returns a string. `decode` returns `Result<Uint8Array, EncodingError>`; `decodeString` adds UTF-8 decoding and returns `Result<string, EncodingError>`.

**Bytes or text?** `decodeString` preserves a leading U+FEFF but replaces malformed UTF-8 with U+FFFD. For example, `Hex.decodeString("ff")` **succeeds** with `"\uFFFD"`. `Schema.StringFromBase64`, `StringFromBase64Url`, and `StringFromHex` behave the same way. To preserve arbitrary bytes, use `decode`. To reject malformed UTF-8, decode the bytes with `new TextDecoder("utf-8", { fatal: true })` and handle its exception.

```ts
import { Result } from "effect"
import { Base64 } from "effect/encoding"

// Encode an employee token payload for transmission
const encoded = Base64.encode("emp-001:merit-2025")  // base64 string
const decoded = Base64.decodeString(encoded)         // Result<string, EncodingError>

if (Result.isSuccess(decoded)) {
  console.log(decoded.success)  // "emp-001:merit-2025"
}

const bytes = Base64.decode(encoded)                 // Result<Uint8Array, EncodingError>

Base64.encodeUnpadded("hello")   // "aGVsbG8" — standard alphabet, no "=" padding
Base64.decodeLenient("-_8")      // Result.succeed(Uint8Array [251, 255])
```

`Base64.decode` expects the standard alphabet and full padding when needed. It's not a canonical spelling check: it ignores CR/LF and unused trailing bits, so both `Zg==` and `Zh==` decode to `f`. Compare against the re-encoded bytes if spelling matters. `decodeLenient` accepts either alphabet, padded or not, but not mixed alphabets or whitespace other than CR/LF.

**Reach for it when** the format calls for standard Base64. To emit unpadded standard text use `encodeUnpadded`; to change the alphabet use [Base64Url](#base64url).

## Base64Url

`effect/encoding/Base64Url` — stable

The URL- and filename-safe alphabet (`-` and `_` instead of `+` and `/`, no padding), with the same `encode` / `decode` / `decodeString` trio. Use it for values that travel in query strings, cookies, or path segments. `Base64Url.encodePadded` keeps the `=` padding for consumers that require it, such as Go's `base64.URLEncoding`; `SchemaGetter.encodeBase64Url` takes the matching `padding` option. Decoding accepts unpadded (`Zg`) and fully padded (`Zg==`) input but rejects partial padding (`Zg=`) with an `EncodingError`.

```ts
import { Base64Url } from "effect/encoding"

const token = Base64Url.encode(new Uint8Array([0xfb, 0xff, 0xbf]))  // "-_-_"
const back = Base64Url.decode(token)                                 // Result<Uint8Array, EncodingError>

Base64Url.encodePadded("fo") // "Zm8="
Base64Url.decode("Zg=")      // Result.fail(EncodingError) — partially padded
```

## Hex

`effect/encoding/Hex` — stable

`Hex.encode` writes two lowercase digits per byte. `decode` accepts either case and fails on an odd length or a non-hex character. Use `decodeString` only for [UTF-8 text](#base64).

`Hex.random(length)` draws from `Math.random()` and is **not cryptographically secure**. Use it for correlation IDs, not secrets. For unpredictable values, pass bytes from the [`SecureRandom`](../interfaces/cryptography#securerandom) service to `Hex.encode`. Supply a small non-negative multiple of eight: the implementation uses `length >>> 3` blocks without validation. `Hex.random(10)` has eight characters, `Hex.random(3)` has none, and negative lengths can become huge unsigned counts.

```ts
import { Hex } from "effect/encoding"

// Hex encoding for audit-log checksums
Hex.encode(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))  // "deadbeef"
Hex.decode("deadbeef")                                 // Result<Uint8Array, EncodingError>

const correlationId = Hex.random(16)  // e.g. "d515b35eeabef8b9"
const traceLikeId = Hex.random(32)    // 32 lowercase hex characters
```

## EncodingError

`effect/encoding/EncodingError` — stable

Handle `Base64`, `Base64Url`, and `Hex` decode failures with [`Result`](../foundations/errors-option-result#result), not `Effect.catch`. They share a `Data.TaggedError` with `_tag: "EncodingError"`, `kind` (`"Decode"` or `"Encode"`), `module`, `input`, and `message`. The [configuration parsers](../concurrency/streaming-channels#json5) also use it. `EncodingError.isEncodingError` narrows `unknown`. Avoid logging the whole error: `input` can contain sensitive data and may already be normalized (for instance, stripped of CR/LF).

```ts
import { Result } from "effect"
import { Base64, EncodingError } from "effect/encoding"

const parsed = Base64.decodeString("not base64!")
if (Result.isFailure(parsed)) {
  const error: EncodingError.EncodingError = parsed.failure
  console.log(error.kind, error.module, error.message)  // "Decode" "Base64" "Length must be a multiple of 4, but is 11"
}
```

## Inspectable

`effect/Inspectable` — stable

Use `Inspectable.Class` or `BaseProto` to customize `toJSON`, `toString`, and `[NodeInspectSymbol]` for debugging. `Inspectable.toJson` applies redaction, calls a zero-argument `toJSON` if present, and returns `"[toJSON threw]"` if inspection throws. It recurses into arrays, **not** ordinary record fields. It is neither a deep sanitizer nor a guarantee that `JSON.stringify` can handle every nested value or cycle.

> **Migration:** A `Result.Success` serializes its value under `success`, matching its property: `JSON.stringify(Result.succeed(1))` is `{"_id":"Result","_tag":"Success","success":1}`, and Node inspection shows the same key. Code that read `value` from serialized or logged results should read `success`. For a wire format, use `Schema.toCodecJson(Schema.Result(...))` rather than `toJSON`.

```ts
import { Inspectable, Formatter } from "effect"

class CompBand extends Inspectable.Class {
  readonly level: number
  readonly min: number
  readonly mid: number
  readonly max: number

  constructor(level: number, min: number, mid: number, max: number) {
    super()
    this.level = level
    this.min = min
    this.mid = mid
    this.max = max
  }

  override toJSON() {
    return { _tag: "CompBand", level: this.level, min: this.min, mid: this.mid, max: this.max }
  }
  override toString(): string {
    return Formatter.format(this.toJSON())
  }
}

console.log(new CompBand(3, 90_000, 120_000, 150_000))
// { _tag: 'CompBand', level: 3, min: 90000, mid: 120000, max: 150000 }

String(new CompBand(3, 90_000, 120_000, 150_000))
// '{"_tag":"CompBand","level":3,"min":90000,"mid":120000,"max":150000}'
```

## Types

`effect/Types` — stable

Type-level utilities — no runtime code. Commonly encountered:

- **`Simplify<A>`** — Flattens intersection types into a readable object shape. Essential for IDE hover text.
- **`UnionToIntersection<T>`** — Converts `A | B | C` to `A & B & C`. Used in requirement accumulation.
- **`Equals<X, Y>`** — Type-level equality check, returns `true` or `false`. Useful in conditional types.
- **`Tags<E>`** — Extracts the string literal union of all `_tag` values from a discriminated union.
- **`Mutable<T>` / `DeepMutable<T>`** — Removes `readonly` in the type only; neither copies nor unfreezes a value. `DeepMutable` recurses through arrays, tuples, maps, sets, and plain records. It leaves primitives, functions, and other objects with function-valued fields or symbol keys alone. This is structural: a class with only data fields can still be transformed.
- **`RequiredKeys<T>`** — The union of `T`'s required property names. Named required keys are still reported when `T` also has an index signature.
- **`NoInfer<A>`** — Prevents TypeScript from using a parameter site as an inference point — useful for pinning type parameters.

Also: `TupleOf`, `TupleOfAtLeast`, `MergeLeft`/`MergeRight`, `Concurrency`, `Invariant`/`Covariant`/`Contravariant` variance wrappers, `ExtractTag`, `ExcludeTag`, `ReasonOf`, and more.

## Utils

`effect/Utils` — stable

`SingleShotGen<T, A>` is an iterator that yields a `T` once and returns the `A` sent back to it. A library can use it to implement `yield*` for a custom type. `Variance` and `Gen<F>` describe generator types; `Option.gen` and `Result.gen` specialize `Gen` to their own type constructors. Sharing the signature does not let you mix their yielded values.

```ts
import { Option } from "effect"
import type { Utils } from "effect"

// A library can pin the common generator signature for its TypeLambda.
const optionGen: Utils.Gen<Option.OptionTypeLambda> = Option.gen

const value = optionGen(function*() {
  const n = yield* Option.some(41)
  return n + 1
}) // Option.some(42)
```

Most applications should use the owning module's `.gen` directly. Reach into `Utils` only when authoring a new Effect-like data type or generator DSL.

## Unify

`effect/Unify` — stable

`Unify.Unify<T>` normalizes unions of types that opt into this protocol. For instance, `Effect<A> | Effect<B>` becomes `Effect<A | B>`. It does not collapse unrelated types into one container.

`Unify.unify(value)` changes the inferred type while returning the same value. It doesn't run an effect, choose a branch, or alter a failure at runtime.

## HKT

`effect/HKT` — stable

`TypeLambda` stands for a type constructor, such as `Option` before you supply its element type. `Kind<F, In, Out2, Out1, Target>` applies it. `Option.OptionTypeLambda` uses only `Target`; `Result.ResultTypeLambda` uses `Target` for success and `Out1` for failure.

**Reach for it when** writing one library interface such as [`Utils.Gen`](#utils) for several type constructors. For a function that only accepts `Option<A>`, use an ordinary type parameter `A`.
