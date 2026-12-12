# Schema in Depth

This page continues the [Schema](schema) guide past the everyday codec work. It covers what you reach for once a schema owns a real boundary: annotations and derived artifacts, serialization codecs, recursive and custom schemas, deliberate construction fallbacks, parse options as boundary policy, optional fields and `null`, Effect data types on the wire, custom error messages, and schemas that need services. Every section builds on the `Type` / `Encoded` model from the main page; the lower-level modules behind it are on [Schema Tooling & Internals](schema-tooling).

## 1. Annotations and derivations

`annotate` attaches metadata (title, description, examples, custom keys) that flows into JSON Schema, error messages, and docs. Derivations from the same schema object: `Arbitrary.schema` (native property-test generator, from `effect/Arbitrary`), `toEquivalence` (structural equality), `toFormatter` (pretty-printer), `toStandardSchemaV1` (Standard Schema interop), `toJsonSchemaDocument`.

```ts
import { Arbitrary, Schema } from "effect"

const CompBand = Schema.Struct({
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  salaryMid: Schema.Finite
}).pipe(
  Schema.annotate({ title: "CompBand", description: "Salary midpoint for a level" })
)

const eq = Schema.toEquivalence(CompBand)
eq({ level: 5, salaryMid: 190000 }, { level: 5, salaryMid: 190000 }) // true

// Native generator for the decoded Type: there is no `Schema.toArbitrary` or
// fast-check bridge; checks like isBetween generate constructively.
const CompBandArb = Arbitrary.schema(CompBand) // Arbitrary<{ level: number; salaryMid: number }>
const fiveBands = Arbitrary.sampleEffect(CompBandArb, { count: 5, seed: 42 })
```

**Three attachment points.** `annotate` documents the decoded side, `Schema.annotateEncoded` the encoded side (the one JSON Schema sees for a transformation), and `Schema.annotateKey` a struct field or tuple element. **`.annotate(...)` called after `.check(...)` lands on the last check**, not on the base schema, and `Schema.resolveAnnotations(schema)` reads from the same place — so annotate first, then add checks, when the metadata describes the schema as a whole. `examples` and `default` annotations are documentation only; they never affect decoding or construction. Annotations accept any string key, so nothing rejects a key the library never reads.

> **Migration:** The v3 `concurrency`, `batching`, and `parseOptions` annotations were removed, but `.annotate({ concurrency: "unbounded", batching: true })` or `.annotate({ parseOptions: { onExcessProperty: "error" } })` still compiles after renaming `.annotations` to `.annotate`, and is silently ignored. Nothing fails: parsing becomes sequential, `Effect.request` calls from sibling elements stop sharing batches, and a nested struct that used to refuse unknown keys now strips them. Search for those keys when migrating and move them to runtime parse options ([section 5](#5-parse-options-are-boundary-policy)).

**Typed custom annotations.** Annotations are an open record. Make a team-specific key (a PII marker, a deprecation flag, a UI hint) type-checked by augmenting the `Annotations` interface, and read it back with `Schema.resolveAnnotations` (key-level ones with `Schema.resolveAnnotationsKey`).

```ts
import { Schema } from "effect"

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly containsPii?: boolean | undefined
    }
  }
}

const NationalId = Schema.String.annotate({ containsPii: true })

const containsPii = (schema: Schema.Top): boolean =>
  Schema.resolveAnnotations(schema)?.["containsPii"] === true
```

**Derivation rules worth knowing.**

| Derivation | Rule | Customize with |
| --- | --- | --- |
| `Schema.toEquivalence` | works on the decoded `Type` side (transformations are dropped first, so a record with transformed keys compares its decoded entries); compares only what the schema describes (extra properties are ignored) and recurses through structs and arrays; schemas that say nothing about structure (`Unknown`, `Any`, an un-annotated declaration) fall back to `Equal.equals` | `Schema.overrideToEquivalence(() => (a, b) => ...)` for "same id means same entity"; a `toEquivalence` annotation on a declaration |
| `Schema.toFormatter` | builds `(value: Type) => string`; it does not validate. `onBefore` receives type-side AST nodes with encoding links removed, so don't rely on encoding metadata or original node identity. Distinct from the issue formatters in [`SchemaIssue`](schema-tooling#schemaissue) and the general [`Formatter`](../operations/observability#formatter) module | `Schema.overrideToFormatter`; a `toFormatter` annotation; an `onBefore(ast, recur)` hook that intercepts node kinds (return `undefined` to keep the default) |
| `Arbitrary.schema` | built-in checks generate constructively; a custom filter is satisfied by rejection unless it carries an `arbitraryConstraint` annotation ([section 5 of Schema](schema#5-refinements-check-and-refine)); a declaration supplies a generatable stand-in with a `toCodecArbitrary` annotation | see [Arbitrary](../tooling/testing-dev-tooling#arbitrary) (unstable) |
| `Schema.toStandardSchemaV1` | see [StandardSchema](schema-tooling#standardschema) | `leafHook`, `checkHook`, `parseOptions` |

```ts
import { Schema } from "effect"

const Employee = Schema.Struct({ id: Schema.Int, displayName: Schema.String })

// Identity-style equality: a renamed employee is still the same entity.
const sameEmployee = Schema.toEquivalence(
  Employee.pipe(Schema.overrideToEquivalence(() => (a, b) => a.id === b.id))
)
sameEmployee({ id: 1, displayName: "Ada" }, { id: 1, displayName: "Ada L." }) // true

// Audit-log formatter that masks every string leaf.
const auditLine = Schema.toFormatter(Employee, {
  onBefore: (ast) => (ast._tag === "String" ? () => "<masked>" : undefined)
})
auditLine({ id: 1, displayName: "Ada" }) // { "id": 1, "displayName": <masked> }
```

Official guides: [Schema Annotations](https://effect.website/docs/v4/schema/annotations) (its `parseOptions` annotation row and its claim that `concurrency` reaches union members are obsolete), [Schema to Equivalence](https://effect.website/docs/v4/schema/equivalence), [Schema to Formatter](https://effect.website/docs/v4/schema/formatter).

## 2. Serialization codecs

**Start with the value your adapter actually hands you.** A parsed response body, a string containing JSON, and an object containing `Date` instances need different decoders.

| Input | Codec | Why |
| --- | --- | --- |
| Already parsed, matches your explicit wire fields | `S` | A `DateFromString` field already knows how to decode a string. |
| Already parsed, follows Effect's JSON conventions | `Schema.toCodecJson(S)` | Derives representations for `Date`, `BigInt`, maps, `Option`, etc. Preserves `S["Type"]`; the static `Encoded` is the broad `Schema.Json`, not a precise object type. |
| JSON text | `Schema.fromJsonString(S)` | Parses text **then runs `S`**. It doesn't derive the JSON representation for you. Wrap `Schema.toCodecJson(S)` instead of `S` when you need both steps. |
| `FormData` or `URLSearchParams` | `Schema.fromFormData(S)` or `Schema.fromURLSearchParams(S)` | Builds a tree from field names and values. Supply string-reading fields or derive `Schema.toCodecStringTree(S)` first. |

JSON Schema generation uses the canonical JSON representation, including custom `toCodecJson` annotations. It cannot express every runtime check. `Schema.toCodecIso` exposes an intermediate representation for optics; it need not be JSON. `Schema.toEncoderXml(S)` goes one way: it uses the string tree and returns a function producing an `Effect` of XML text with raw `SchemaIssue.Issue` failures.

```ts
import { Schema } from "effect"

const Grant = Schema.Struct({
  employeeId: Schema.String,
  shares: Schema.Natural,
  grantedAt: Schema.Date
})

// Runtime value <-> JSON-safe object. Date encodes as an ISO string.
const GrantJson = Schema.toCodecJson(Grant)
const encoded = Schema.encodeUnknownSync(GrantJson)({
  employeeId: "e-42",
  shares: 4_000,
  grantedAt: new Date("2026-08-12T10:00:00.000Z")
})
const decoded = Schema.decodeUnknownSync(GrantJson)(encoded)

// Complete JSON-text boundary: string <-> decoded Grant. Derive the JSON-safe
// representation first, then parse/stringify that representation.
const GrantFromJsonText = Schema.fromJsonString(GrantJson)
const text = Schema.encodeSync(GrantFromJsonText)(decoded)
const roundTrip = Schema.decodeUnknownSync(GrantFromJsonText)(text)
```

**Repeated fields.** A lone `tag=x` is a string; `tag=x&tag=y` yields an array. `toCodecArrayFromSingle` adds singleton decoding to array schemas without treating commas as separators. Omission is still different from a singleton.

```ts
import { Schema } from "effect"

const Search = Schema.Struct({ page: Schema.Natural, tag: Schema.Array(Schema.String) })
const Query = Schema.fromURLSearchParams(
  Schema.toCodecArrayFromSingle(Schema.toCodecStringTree(Search))
)
const read = Schema.decodeSync(Query)
read(new URLSearchParams("page=4&tag=x"))       // { page: 4, tag: ["x"] }
read(new URLSearchParams("page=4&tag=x&tag=y")) // { page: 4, tag: ["x", "y"] }
```

Form/query bracket paths are built by `SchemaGetter.makeTreeRecord`. Indexed containers become arrays only when there are at most **20 holes** below the highest index; sparser input such as `items[4294967294]=x` becomes an object keyed by index strings instead of a huge sparse array.

**Go services.** `Schema.toCodecGoJson(schema)` (unstable) wraps the canonical JSON codec for responses written by Go's `encoding/json`, which writes nil slices and maps as `null`: a `null` optional key decodes as a missing key, and a `null` required array or record decodes as an empty collection; schemas that already accept `null` are left alone. It covers only those `null` rules — durations, base64 bytes, and numbers-as-strings still belong in the field schemas.

The JSON Schema and schema representation of `fromJsonString(schema)` keep the inner schema as `contentSchema` with `contentMediaType: "application/json"`, so tools and OpenAPI (including SSE event data) see what the string contains.

Do not use the internal `Schema.UnknownFromJsonString`; compose `Schema.fromJsonString(Schema.Unknown)` when the JSON value is intentionally unknown. The JSON forms of `Option`, `Result`, `Exit`, collections, and `Duration` are tabulated in [Effect data types at the boundary](#7-effect-data-types-at-the-boundary).

## 3. Recursive and custom schemas

Use `Schema.suspend(() => schema)` to make a recursive edge lazy. Recursive declarations are the main case where an explicit `Schema.Codec<Type, Encoded>` annotation is useful because TypeScript cannot infer a self-reference safely. For an otherwise unsupported runtime type, use `Schema.declare(guard, annotations?)`; use `declareConstructor` when the custom type itself is parameterized by child schemas. Prefer `Schema.instanceOf` for ordinary class-instance checks.

```ts
import { Schema } from "effect"

interface OrgNode {
  readonly employeeId: string
  readonly reports: ReadonlyArray<OrgNode>
}

const OrgNode: Schema.Codec<OrgNode> = Schema.Struct({
  employeeId: Schema.String,
  reports: Schema.Array(
    Schema.suspend((): Schema.Codec<OrgNode> => OrgNode)
  )
})

const Url = Schema.declare(
  (value): value is URL => value instanceof URL,
  { expected: "URL" }
)
```

**When `Encoded` differs from `Type`.** `Schema.Codec<OrgNode>` only works while both sides coincide. As soon as a field transforms (`DateFromString`, `FiniteFromString`), annotate the `suspend` thunk with both parameters — `Schema.Codec<Node, NodeEncoded>` — or TypeScript reports an assignability error. Keep the non-recursive fields in a constant and derive both interfaces from it, adding only the recursive member by hand. A recursive `Schema.Class` follows the same rule with the class itself as the `Type` (`Schema.Codec<Department, DepartmentEncoded>`), and mutually recursive schemas annotate the `suspend` on each back-edge.

```ts
import { Schema } from "effect"

const fields = { name: Schema.String, openedAt: Schema.DateFromString }

interface Department extends Schema.Struct.Type<typeof fields> {
  readonly children: ReadonlyArray<Department>
}
interface DepartmentEncoded extends Schema.Struct.Encoded<typeof fields> {
  readonly children: ReadonlyArray<DepartmentEncoded>
}

const Department = Schema.Struct({
  ...fields,
  children: Schema.Array(
    Schema.suspend((): Schema.Codec<Department, DepartmentEncoded> => Department)
  )
})
```

**Give a declaration an encoded form.** `Schema.declare` only knows how to *recognize* a value. Without a `toCodecJson` or `toCodec` annotation, `Schema.toCodecJson` uses `Json` as the encoded schema: JSON-native declaration values can encode unchanged, while non-JSON values such as `URL` instances fail with `Expected JSON value`. Supply an explicit representation when the domain value is not already JSON or needs a different wire shape. The mechanism is an annotation returning `Schema.link<T>()(representationSchema, { decode, encode })`: `toCodecJson` for the JSON form, `toCodecStringTree` / `toCodecIso` for the other canonical codecs, `toCodecArbitrary` for a generatable stand-in, plus `toEquivalence` and `toFormatter`. Inside a custom parser, build issues as `new SchemaIssue.InvalidType(ast, input, options)` / `new SchemaIssue.InvalidValue({ message }, input, options)` so `reportInput` is honored.

```ts
import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect"

// A teaching declaration; for real URLs use the built-in Schema.URL / Schema.URLFromString.
const BenefitsPortalUrl = Schema.declare(
  (value): value is URL => value instanceof URL,
  {
    expected: "URL",
    toCodecJson: () =>
      Schema.link<URL>()(Schema.String, {
        decode: SchemaGetter.transformEffect((text: string, options) =>
          Effect.try({
            try: () => new URL(text),
            catch: () => new SchemaIssue.InvalidValue({ message: "not a URL" }, text, options)
          })
        ),
        encode: SchemaGetter.transform((url: URL) => url.href)
      })
  }
)

const PortalJson = Schema.toCodecJson(Schema.Struct({ portal: BenefitsPortalUrl }))
Schema.encodeUnknownSync(PortalJson)({ portal: new URL("https://benefits.example.com") })
// { portal: "https://benefits.example.com/" }
```

In generic helpers, use `S extends Schema.Top` (or a narrower constraint) and return `S`-derived types. Avoid broad `Schema.Top`, `Schema.Schema<T>`, or `Schema.Codec<T, E>` annotations on concrete non-recursive schemas: widening erases mutability, optionality, constructor, and other type-level metadata baked into the precise schema.

Official guides: [Advanced Usage](https://effect.website/docs/v4/schema/advanced-usage) (mutual recursion, declarations with type parameters), [Class APIs](https://effect.website/docs/v4/schema/classes) (recursive classes).

## 4. Construction and deliberate fallbacks

**Construction is not decoding.** `.make`, `.makeOption`, `.makeEffect`, and class `new` accept constructor input: decoded values, with fields covered by constructor defaults allowed to be absent. `Schema.FiniteFromString.make` wants a number, not text. A field with only a [decoding default](schema#8-default-values) is still required at construction.

| Constructor | On invalid input | Use when |
| --- | --- | --- |
| `.make(input)` / `new Class(input)` | throws a plain `Error("Schema validation failed")` whose `cause` is the `SchemaIssue.Issue` — not a `SchemaError`, and the message is not formatted | invalid input is a programming bug |
| `.makeOption(input)` | `Option.none()` | probing |
| `.makeEffect(input)` | fails with the raw `SchemaIssue.Issue` | the failure should stay typed |

```ts
import { Schema, SchemaIssue } from "effect"

const Level = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))

try {
  Level.make(42)
} catch (error) {
  // The thrown message is generic; the structured issue rides in `cause`.
  if (error instanceof Error && SchemaIssue.isIssue(error.cause)) {
    console.log(SchemaIssue.makeFormatterDefault()(error.cause)) // Expected a value between 1 and 10
  }
}

Level.makeOption(42)                    // Option.none()
Level.make(42, { disableChecks: true }) // 42 — a deliberate hole
```

> **Warning:** `{ disableChecks: true }` skips checks, not shape validation. It leaves constructor defaults in place during construction and still runs conversions during decoding. `Level.make(42, { disableChecks: true })` bypasses the range check; it does not turn a string into a number. Never use this as an ingress default.

**Missing is not malformed.** Use a decoding default for an omitted page size: a supplied `"oops"` should still fail. `Schema.catchDecoding` instead handles a parse **failure**. Its handler receives the raw issue and can re-fail or return an Effect of `Option.some(replacement)` in `Type` terms. The replacement still has to satisfy the decoded schema. `Option.none()` means no value was produced, not a valid replacement for a required field. `catchEncoding` works in `Encoded` terms; the `WithContext` variants can require services. Keep recovery local to the field and failure you actually intend to tolerate.

Official guide: [Default Constructors](https://effect.website/docs/v4/schema/default-constructors) (it types `makeEffect` as failing with `SchemaError` and prints formatted text for a throwing `make`; use the behavior in the table above).

## 5. Parse options are boundary policy

A schema describes a shape; parse options describe how *this boundary* wants that shape parsed. **Keep them at the call site, not in the schema**, so one schema can back a strict ingress and a tolerant reader without being duplicated.

| Option | Default | Effect |
| --- | --- | --- |
| `errors` | `"first"` | `"all"` collects every issue the traversal can reach |
| `onExcessProperty` | `"ignore"` | `"ignore"` **strips** undeclared keys from the result; `"error"` fails with an unexpected-key issue at that path. Applies to decoding and encoding, at every nesting level |
| `concurrency` | sequential | `number \| "unbounded"` with `Effect.forEach` semantics, for effectful children. There is no batching option: sibling `Effect.request` calls share a resolver batch only when this lets them be pending together. Under sequential parsing, children that each await one request send separate batches; requests started concurrently inside one transformation, or by other fibers, still batch. Bound batch sizes on the `RequestResolver`, not here |
| `reportInput` | `false` | attaches inputs to issues by reference (`SchemaIssue.hasInput`); even formatted messages can then contain secrets or PII |
| `disableChecks` | `false` | skips checks, still applies defaults and transformations ([section 4](#4-construction-and-deliberate-fallbacks)) |

```ts
import { Schema } from "effect"

const PayrollTarget = Schema.Struct({
  id: Schema.NonEmptyString,
  timeoutMs: Schema.Int.check(Schema.isGreaterThan(0))
})

// Tolerant reader: undeclared keys are stripped from the result.
const decodeLenient = Schema.decodeUnknownEffect(PayrollTarget)

// Strict ingress: a typo'd or smuggled key is an error; report everything at once.
const decodeStrict = Schema.decodeUnknownEffect(PayrollTarget, {
  onExcessProperty: "error",
  errors: "all"
})

const input = { id: "adp", timeoutMs: 5_000, admin: true }
const lenient = decodeLenient(input) // succeeds with { id: "adp", timeoutMs: 5000 }
const strict = decodeStrict(input)   // fails: Expected no excess property at ["admin"]

// Options given when applying the decoder override the creation-time ones, key by key.
const firstOnly = decodeStrict(input, { errors: "first" })
```

- **The excess-property policy is part of the contract.** A struct *looks* strict in its type while the runtime quietly accepts `{ id, admin: true }` and drops the extra key. That is right for a tolerant reader or a projection, and wrong for a config file, a signed payload, a PATCH body, or any input where a typo'd or smuggled key must be noticed. Decide per boundary and test the chosen policy — it is the case most often forgotten.
- **The same option name controls [JSON Schema generation](schema-tooling#jsonschema).** Pass `"error"` in both places when the published document and the runtime parser must agree.
- **To keep unknown keys, model them** with `Schema.Record` or `Schema.StructWithRest` ([section 4 of Schema](schema#4-unions-literals-records-tuples)). There is no `onExcessProperty: "preserve"` option, because it would let unvalidated values cross the boundary.
- **`Schema.Struct({})` is not an empty-object validator.** Like TypeScript's `{}`, it accepts any non-nullish value unchanged, even under `"error"`. For a parsed JSON object with no keys use `Schema.Record(Schema.String, Schema.Never)`.
- **Options apply to the whole operation.** A `parseOptions` *annotation* does not affect parsing, so there is no per-node override; there is no `propertyOrder` option either, and decoded key order is unspecified — sort at presentation time if order matters.
- **Excess-property checks only see enumerable own properties.** A non-enumerable own property — `Error#stack` on a `TaggedError` instance, for example — is never flagged as an excess property, even under `onExcessProperty: "error"`, unless the schema explicitly declares it; the same rule applies to the properties an index signature can match.
- **`errors: "all"` does not mean "every rule ran".** An invalid field prevents a struct-level check from running (a cross-field rule is reported only once its fields parse), and an aborting filter stops later checks. Do not assert on the absence of an issue under `"all"`.
- **`concurrency` parallelizes product children only** — tuple and array elements, struct fields, record entries, structs with rest — independently at each nesting level. Union members always stay sequential, because speculatively running candidates would execute transformations that are not selected. With `errors: "first"` the first *observed* failure interrupts its siblings; array order is preserved, but issue order (and the winner of colliding transformed record keys) follows completion order.

## 6. Optional fields, null, and Option

For a PATCH body, absence can mean “leave it alone”, `null` “clear it”, and a string “replace it”. Use `Schema.optionalKey(Schema.NullOr(Schema.String))` to keep those instructions distinct. `OptionFromOptionalNullOr` would turn the first two into the same `None`.

This table is for **direct struct decoding**, with an inner schema `S` such as `Schema.String` that accepts neither `undefined` nor `null`. Valid present values become `A` or `Some<A>`; malformed values fail.

| Field schema | Key absent | `undefined` | `null` | Decoded `Type` | `None` encodes to |
| --- | --- | --- | --- | --- | --- |
| `Schema.optionalKey(S)` | absent | **fails** | fails | `key?: A` | — |
| `Schema.optional(S)` | absent | `undefined` | fails | `key?: A \| undefined` | — |
| `Schema.optionalKey(Schema.NullOr(S))` | absent | fails | `null` | `key?: A \| null` | — |
| `Schema.OptionFromOptionalKey(S)` | `None` | fails | fails | `Option<A>` | absent key |
| `Schema.OptionFromOptional(S)` | `None` | `None` | fails | `Option<A>` | absent key |
| `Schema.OptionFromOptionalNullOr(S)` | `None` | `None` | `None` | `Option<A>` | absent key, or `{ onNoneEncoding: null \| undefined }` |
| `Schema.OptionFromNullOr(S)` | fails | fails | `None` | `Option<A>` | `null` |
| `Schema.OptionFromUndefinedOr(S)` | fails | `None` | fails | `Option<A>` | `undefined` |
| `Schema.OptionFromNullishOr(S)` | fails | `None` | `None` | `Option<A>` | `undefined`, or `{ onNoneEncoding: null }` |

```ts
import { Schema } from "effect"

const Employee = Schema.Struct({
  name: Schema.String,
  nickname: Schema.OptionFromOptionalKey(Schema.String),       // wire: key may be absent
  managerId: Schema.OptionFromNullOr(Schema.FiniteFromString), // wire: numeric string or null (a nullable column)
  phone: Schema.OptionFromOptionalNullOr(Schema.String)        // wire: absent | undefined | null
})

Schema.decodeUnknownSync(Employee)({ name: "Ada", managerId: null })
// { name: "Ada", nickname: Option.none(), managerId: Option.none(), phone: Option.none() }
```

- **`optionalKey` permits omission; a present value still goes to `S`.** `optionalKey(Schema.String)` rejects `{ key: undefined }` even though TypeScript allows it with `exactOptionalPropertyTypes` off. `optional` also accepts `undefined`. JSON has no `undefined`: `toCodecJson` on a struct with `optional(Schema.String)` uses `null` for a present `undefined`, unlike the direct decoder above.
- **`Schema.Option(S)` is not a wire codec.** It expects an actual `Option` on both sides and only transforms the payload, so raw JSON fails with `Expected Option`. The `OptionFrom*` family is what bridges wire absence to `Option`; [section 7](#7-effect-data-types-at-the-boundary) covers the JSON form of a real `Option`.
- **`null` is never absence unless the schema says so.** To collapse a wire `null` into an absent key (or a missing key into `null`), compose `optionalKey(NullOr(S))` with a `decodeTo` whose getters use `SchemaGetter.transformOptional` — see the example under [SchemaGetter](schema-tooling#schemagetter).

Official guide: [Advanced Usage](https://effect.website/docs/v4/schema/advanced-usage).

## 7. Effect data types at the boundary

**Two steps, not one.** The constructors for Effect's own data types — `Schema.Option`, `Schema.Result`, `Schema.Exit`, `Schema.ReadonlyMap`, `Schema.ReadonlySet`, `Schema.HashMap`, `Schema.HashSet`, `Schema.Duration`, `Schema.Redacted` — take the *runtime value* on both sides and apply the inner schemas only to the contents. The wire form is a separate, explicit step: `Schema.toCodecJson(schema)`.

```ts
import { HashMap, Schema } from "effect"

const MeritBudgets = Schema.HashMap(Schema.String, Schema.FiniteFromString)

// Runtime value on both sides: HashMap<string, string> -> HashMap<string, number>.
// Raw JSON fails here with "Expected HashMap".
Schema.decodeUnknownSync(MeritBudgets)(HashMap.make(["eng", "100"]))

// The JSON form is opt-in: an array of [key, value] entries.
const MeritBudgetsJson = Schema.toCodecJson(MeritBudgets)
Schema.decodeUnknownSync(MeritBudgetsJson)([["eng", "100"]]) // HashMap with "eng" -> 100
```

| Schema | Canonical JSON form (`toCodecJson`) |
| --- | --- |
| `Schema.Option(A)` | `{ _tag: "None" }` or `{ _tag: "Some", value }` |
| `Schema.Result(A, E)` | `{ _tag: "Success", success }` or `{ _tag: "Failure", failure }` |
| `Schema.Exit(A, E, D)` | `{ _tag: "Success", value }` or `{ _tag: "Failure", cause: [...] }`. `cause` is a flat array of reasons such as `{ _tag: "Fail", error }` and `{ _tag: "Die", defect }`. With `Schema.Defect()` an error can travel as `{ name, message }` and decode to a JavaScript `Error`, not the original subclass. |
| `ReadonlySet` / `HashSet` | array of items |
| `ReadonlyMap` / `HashMap` | array of `[key, value]` entries |
| `Schema.Duration` | `{ _tag: "Millis", value }`, `{ _tag: "Nanos", value: "-3" }` (nanoseconds as decimal text), or an infinity tag, so infinite and sub-millisecond durations survive |

**Pick a `Duration` codec by the precision you promise.**

| Codec | `Encoded` | Notes |
| --- | --- | --- |
| `Schema.Duration` | a `Duration` | no wire claim; derive `toCodecJson` for the tagged form above |
| `Schema.DurationFromMillis` | `number` | floating-point milliseconds can lose precision: `9007199254740991n` ns comes back as `9007199254740992n` ns. `NaN` decodes to zero. |
| `Schema.DurationFromNanos` | `bigint` | preserves nanosecond counts; encoding infinity fails |
| `Schema.DurationFromString` | `string` | decodes duration strings such as `"250 millis"`; `Config.Duration` uses it. Very large millisecond values can encode in exponent notation (`"1e+25 millis"`), which the decoder rejects. |
| `Schema.DurationFromIsoString` | `string` | ISO 8601 (`"PT1H30M"`, `"P1W2D"`) via [`Duration.fromIso` / `formatIso`](../concurrency/scheduling-time#duration); rejects years and months; encoding fails for infinite durations |

The general lesson: when the encoded carrier is narrower than the `Type`, either constrain the `Type` with a check (which also constrains the derived arbitrary) or exclude that field from generic round-trip properties and test it with explicit values.

**Other boundary schemas in `effect/Schema`.**

| Area | Schemas | Notes |
| --- | --- | --- |
| Secrets | `Schema.Redacted(S, { label?, disallowJsonEncode? })`, `Schema.RedactedFromValue(S, { label?, disallowEncode? })` | the first expects a `Redacted` on both sides and transforms its contents; the second decodes a raw value and wraps it. **Redaction is not wire protection**: both expose the value on JSON encoding by default. Set the respective flag to `true` to fail instead. |
| Sizes | `Schema.ByteSize`, `ByteSizeFromString`, `ByteSizeFromBigInt`, `ByteSizeFromNumber` | the string form requires a unit (`"5 MiB"`) and encodes the exact count as `"5242880 bytes"`; see [ByteSize](functional-toolkit#bytesize) |
| Exact fractions (unstable) | `Schema.Rational`, `Schema.RationalFromString` | the first validates `Rational` values and encodes to `"numerator/denominator"` under `toCodecJson`; the second decodes that text from a string field; see [Rational](functional-toolkit#rational) |
| Graphs | `Schema.Graph("directed" \| "undirected", node, edge)` | immutable [Graph](data-structures#graph) values; derive `toCodecJson` for a `{ type, nodes, edges }` snapshot |
| Network (unstable) | `Schema.IpAddressFromString`, `Ipv4AddressFromString`, `Ipv6AddressFromString`, `IpNetworkFromString`, `InetAddressFromString`, `MacAddressFromString` | text to `effect/net` values; malformed text fails with a specific message |
| Versions (unstable) | `Schema.SemVer`, `Schema.SemVerFromString`, `Schema.SemVerRange`, `Schema.SemVerRangeFromString` | strict SemVer 2.0.0 and npm-style ranges; see [SemVer](functional-toolkit#semver) |
| Crypto keys (unstable) | `Schema.AeadKey`, `MacKey`, `SignaturePrivateKey`, … with `*FromBytes` / `*FromFormat` codecs | opaque key values for the `effect/crypto` services; the byte and format codecs for secret or private keys only decode unless constructed with `{ allowEncode: true }` — see [Cryptography](../interfaces/cryptography) |
| HTTP (unstable) | `Schema.UrlParams`, `Schema.Headers`, `Schema.Cookies`, `Schema.RecordFromUrlParams`, `Schema.RecordFromCookies`, `Schema.JsonFromUrlParamsField(field)`, `Schema.DateTimeUtcFromHttpDate`, `Schema.RetryAfterFromString`, `Schema.LinkHeaderFromString` | live in `effect/Schema`, not the HTTP modules; usage lives with [UrlParams](../interfaces/http-server#urlparams). `LinkHeaderFromString` decodes an RFC 8288 `Link` header into `{ target, rel, params }` entries and never fails on a string, because its parser is lenient; for reading links from a response see [HttpClientResponse](../interfaces/http-client#httpclientresponse) |

Official guide: [Effect Data Types](https://effect.website/docs/v4/schema/effect-data-types).

## 8. Custom error messages

Messages are plain annotations on the node that fails. The default formatters honor them first and fall back to generated text.

| Failure | Where the text goes |
| --- | --- |
| Type mismatch | `.annotate({ message })` on the base schema, **before** any `.check(...)` |
| A failed built-in check | the check's trailing argument: `Schema.isMinLength(3, { message })`, or `{ expected }` to keep the `Expected ...` wording |
| A nested type mismatch | `identifier` — the message reads `Expected RaiseForm` instead of a structural dump |
| Missing key | `Schema.annotateKey({ messageMissingKey })` on the field |
| Unexpected key (under `onExcessProperty: "error"`) | `messageUnexpectedKey` on the struct |

```ts
import { Result, Schema, SchemaIssue } from "effect"

const RaiseForm = Schema.Struct({
  employeeId: Schema.String.annotate({ message: "employee id must be text" })
    .check(Schema.isMinLength(3, { message: "employee id is too short" }))
    .pipe(Schema.annotateKey({ messageMissingKey: "employee id is required" })),
  percent: Schema.Finite.annotate({ identifier: "RaisePercent" }),
  level: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: 10 }, { expected: "a level from 1 to 10" })
  )
}).annotate({ identifier: "RaiseForm", messageUnexpectedKey: "unknown field" })

const result = Schema.decodeUnknownResult(RaiseForm)(
  { percent: "x", level: 99, extra: 1 },
  { errors: "all", onExcessProperty: "error" }
)
if (Result.isFailure(result)) {
  console.log(SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues)
  // [ { path: ["extra"],      message: "unknown field" },
  //   { path: ["employeeId"], message: "employee id is required" },
  //   { path: ["percent"],    message: "Expected RaisePercent" },
  //   { path: ["level"],      message: "Expected a level from 1 to 10" } ]
}
```

- **`.annotate(...)` after `.check(...)` targets the last check.** `Schema.String.check(Schema.isMinLength(3)).annotate({ message })` customizes the length failure and leaves the type mismatch as `Expected string`.
- **A transformation has three message sites**: the source schema, the getter's own issue, and the target schema.
- **Schema-side text or presentation-side text — pick one owner.** Annotations suit messages that belong to the contract (or i18n keys); [formatter hooks](schema-tooling#schemaissue) suit wording that belongs to one UI.

Official guide: [Error Messages](https://effect.website/docs/v4/schema/error-messages).

## 9. Effectful schemas and services

A getter may do asynchronous work or `yield*` a service. The schema's `DecodingServices` flow into the `R` of `decodeUnknownEffect`; `EncodingServices` flow into the corresponding encoder. Use an Effect runner to provide those services. An asynchronous, service-free codec can also use a Promise runner, but not a synchronous one ([section 1 of Schema](schema#1-decoding-and-encoding-pick-your-result-style)).

```ts
import { Context, Effect, Schema, SchemaGetter, SchemaIssue } from "effect"
import type { Layer } from "effect"

class EmployeeDirectory extends Context.Service<EmployeeDirectory, {
  readonly exists: (id: string) => Effect.Effect<boolean>
}>()("app/EmployeeDirectory") {}

const KnownEmployeeId = Schema.NonEmptyString.pipe(
  Schema.decode({
    decode: SchemaGetter.transformEffect((id: string, options) =>
      Effect.gen(function*() {
        const directory = yield* EmployeeDirectory
        if (yield* directory.exists(id)) return id
        return yield* Effect.fail(
          new SchemaIssue.InvalidValue({ message: "unknown employee" }, id, options)
        )
      })
    ),
    encode: SchemaGetter.passthrough()
  })
)
// typeof KnownEmployeeId.DecodingServices is EmployeeDirectory

const RaiseBatch = Schema.Array(
  Schema.Struct({ employeeId: KnownEmployeeId, percent: Schema.Finite })
)

declare const DirectoryLive: Layer.Layer<EmployeeDirectory>

// Eight lookups at a time; the requirement is discharged where the program is assembled.
const decodeBatch = (input: unknown) =>
  Schema.decodeUnknownEffect(RaiseBatch)(input, { concurrency: 8, errors: "all" }).pipe(
    Effect.provide(DirectoryLive)
  )
```

| Need | Use |
| --- | --- |
| Convert with a service or async step | `SchemaGetter.transformEffect((value, options) => Effect)` — fail with a `SchemaIssue` |
| Validate without changing the value | `SchemaGetter.checkEffect` inside `Schema.decode({ ... })` ([SchemaGetter](schema-tooling#schemagetter)) |
| A default or fallback that needs a service | an effectful default ([section 8 of Schema](schema#8-default-values)) or `Schema.catchDecodingWithContext` |
| Run children in parallel | the `concurrency` parse option ([section 5](#5-parse-options-are-boundary-policy)) |

**Keep the requirement visible.** A lookup hidden inside a synchronous predicate cannot be provided, mocked, traced, or interrupted; a getter that names its service can. And keep the two questions apart: a schema answers "does this input have the required shape and local constraints, given reference data?"; whether the operation may happen *now* (budget left, cycle open) is domain policy that belongs in a service, with its own tagged error.

**Reach for it when** you need to validate, parse, serialize, or describe data crossing any boundary.
