# Schema — From External Input to Domain and Back

An equity grant arrives as JSON. Its timestamp is text, the service needs a `Date`, and the caller must not choose the server's `recordedAt` field. We'll decode the request, decide whether to accept it, construct a grant, and encode it for storage. Along the way we'll distinguish a bad request from bad stored data and from a valid request the business declines.

Use [Schema](../data/schema) for the complete module reference, [Errors, Option & Result](../foundations/errors-option-result) for failure modeling, [Configuration & Secrets](../foundations/configuration-secrets) for StringTree-backed configuration, and [HttpApi](../interfaces/http-api), [RPC](../interfaces/rpc), [SQL](../interfaces/sql), and [Persistence](../tooling/persistence) for the boundaries that consume Schemas.

## The boundary pipeline

A robust data path has five explicit stages:

1. **Carrier** — unknown JSON, text, `FormData`, `URLSearchParams`, a database row, or an RPC payload.
2. **Codec** — a `Schema.Codec<Type, Encoded, DecodingServices, EncodingServices>` that validates and transforms in both directions.
3. **Domain value** — the decoded `Type`, which application code can trust.
4. **Application logic** — services accept domain values and return domain values or typed errors; they do not cast unknown data.
5. **Representation** — encoding validates the outbound value and turns it into the exact carrier/storage shape.

The important distinction is `Type` versus `Encoded`. `Schema.DateFromString` has `Type = Date` and `Encoded = string`; `Schema.FiniteFromString` has `Type = number` and `Encoded = string`. A plain `Schema.Date` validates an in-memory `Date` but does not by itself claim that the wire contains an ISO string.

### Answer eight questions before writing the schema

A boundary schema is a small contract. Write the answers down (a comment above the schema is enough) before choosing combinators:

1. **Producer and trust** — who creates this input, and why is it trusted or not?
2. **`Encoded`** — what can arrive, including which keys may be absent, `null`, or (outside JSON) `undefined`.
3. **`Type`** — the value application code wants to hold.
4. **Decode behavior** — normalization, defaults, and any service the decoder needs.
5. **Encode behavior** — what is written back, and what is lost if decoding normalized.
6. **Failure detail** — first error or all errors, and whether rejected input may be reported.
7. **Excess-key policy** — strip or reject ([parse options](../data/schema-in-depth#5-parse-options-are-boundary-policy)).
8. **Equivalence** — the relation under which a round trip is expected to hold.

Separate schemas for one concept are legitimate when representation or disclosure differs (a public DTO and a persisted row). Join them with a named, tested mapping or a shared field set — never with `as`, an object spread that happens to type-check, or a duplicated field list.

### Pick the runner for the surrounding code

The same Schema can be run in several styles. Pick at the boundary rather than forcing the whole application into one error representation.

| Surrounding code | Runner | Failure shape |
| --- | --- | --- |
| Effect program | `decodeUnknownEffect` / `encodeUnknownEffect` | typed `SchemaError` channel |
| Pure branching | `decodeUnknownResult` / `encodeUnknownResult` | `Result` |
| Optional probe | `decodeUnknownOption` / `encodeUnknownOption` | `Option`, no diagnostics |
| Validated trusted edge | `decodeUnknownSync` / `encodeUnknownSync` | throws `SchemaError` |
| Promise-only host | `decodeUnknownPromise` / `encodeUnknownPromise` | rejected Promise |

Prefer the Effect runner inside services. Use it whenever the chosen direction requires services. For asynchronous work without services the Promise runner also works. `Sync`, `Result` and `Option` require synchronous parsing. Drop `Unknown` when the caller already has the expected input type: `encodeEffect(S)` takes `S["Type"]` but **still validates it**. `.makeOption` is for construction, not decoding.

> **Warning:** `Effect.sync(() => Schema.decodeUnknownSync(S)(input))` compiles, has error type `never`, and turns bad input into a defect that no `Effect.catchTag("SchemaError", ...)` can handle. Malformed input is an *expected* boundary outcome: keep it in the typed channel with `Schema.decodeUnknownEffect`.

## Start with the external contract

Suppose an API accepts a grant request as JSON. The external timestamp is text; the domain wants a `Date`. The identifier is a positive branded integer, and shares are a non-negative safe integer.

> **Example status — Runnable:** the block decodes a JSON request into a typed value.

```ts
import { Effect, Schema } from "effect"

const EmployeeId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("EmployeeId")
)
type EmployeeId = typeof EmployeeId.Type

const CreateGrantRequest = Schema.Struct({
  employeeId: EmployeeId,
  shares: Schema.Natural,
  grantedAt: Schema.DateFromString,
  note: Schema.optionalKey(Schema.String)
}).annotate({
  title: "CreateGrantRequest",
  description: "External request for a new equity grant"
})

type CreateGrantRequest = typeof CreateGrantRequest.Type
type CreateGrantRequestEncoded = typeof CreateGrantRequest.Encoded

const CreateGrantFromJsonText = Schema.fromJsonString(CreateGrantRequest)

const input = `{
  "employeeId": 42,
  "shares": 4000,
  "grantedAt": "2026-08-12T10:00:00.000Z"
}`

const program = Effect.gen(function*() {
  const request = yield* Schema.decodeEffect(CreateGrantFromJsonText)(input, {
    onExcessProperty: "error"
  })
  return {
    id: request.employeeId,
    isDate: request.grantedAt instanceof Date,
    iso: request.grantedAt.toISOString()
  }
})

console.log(await Effect.runPromise(program))
// { id: 42, isDate: true, iso: "2026-08-12T10:00:00.000Z" }
```

Notice the **three different inputs** implied by the example:

| What you have | What to do | `grantedAt` |
| --- | --- | --- |
| Raw body text | `Schema.decodeEffect(CreateGrantFromJsonText)(text, options)` | still inside a JSON string |
| Already parsed body, still untrusted | `Schema.decodeUnknownEffect(CreateGrantRequest)(body, options)` | string in `CreateGrantRequestEncoded` |
| Successful result of either decoder | pass `CreateGrantRequest` to the service | `Date` |

Here `options` sets `onExcessProperty: "error"`. Without it, a caller-supplied `recordedAt` would be silently dropped. Invalid JSON, missing required fields, negative shares and unparseable dates fail with `SchemaError`. An absent `note` is accepted; `note: null` is not.

**Decide what counts as a timestamp.** `DateFromString` uses JavaScript parsing, not a strict ISO grammar. In Node, `"2026-02-30"` becomes March 2. If the contract requires the exact UTC spelling produced by `toISOString()`, check the original text against the parsed date's ISO string after verifying the date is valid. Once decoding has normalized the input, the original spelling is gone.

## Separate transport input from the domain model

Sometimes the transport contract and domain value happen to have the same fields. They still have different responsibilities: a request describes what an external caller may submit; a domain class describes what the application owns after acceptance.

Keep domain-only fields, generated identifiers, and invariants out of the incoming schema. Construct the domain value after policy succeeds.

> **Example status — Contextual:** it uses `EmployeeId` and `CreateGrantRequest` from the preceding block.

```ts
import { Clock, Effect, Schema } from "effect"

const GrantId = Schema.String.check(Schema.isMinLength(1)).pipe(
  Schema.brand("GrantId")
)

class Grant extends Schema.Class<Grant>("handbook/Grant")({
  id: GrantId,
  employeeId: EmployeeId,
  shares: Schema.Natural,
  grantedAt: Schema.Date,
  recordedAt: Schema.Date
}) {}

class GrantPolicyViolation extends Schema.TaggedError<GrantPolicyViolation>()(
  "GrantPolicyViolation",
  { employeeId: EmployeeId, reason: Schema.String }
) {}

const acceptGrant = Effect.fn("acceptGrant")(
  function*(request: CreateGrantRequest) {
    if (request.shares === 0) {
      return yield* new GrantPolicyViolation({
        employeeId: request.employeeId,
        reason: "a grant must contain at least one share"
      })
    }

    const now = new Date(yield* Clock.currentTimeMillis)
    const id = yield* Schema.decodeUnknownEffect(GrantId)(
      `${request.employeeId}:${request.grantedAt.toISOString()}`
    )

    return new Grant({
      id,
      employeeId: request.employeeId,
      shares: request.shares,
      grantedAt: request.grantedAt,
      recordedAt: now
    })
  }
)
```

`shares: -1` never reaches `acceptGrant`; `shares: 0` reaches it and fails with `GrantPolicyViolation`. A budget lookup or uniqueness check belongs here, not in a synchronous field validator. The example deliberately drops the request-only `note`. Its derived ID collides for two grants to the same employee at the same instant; use a generated ID or enforce that uniqueness rule in storage.

## Treat stored rows as another encoded form

A database row is a third representation of the same concept, with its own rules: snake_case columns, integer booleans, exact numerics delivered as text, driver-specific timestamps. Two shortcuts cause most storage bugs: using the decoded domain type as the row type (a cast at the driver), and assuming the HTTP encoding is also the storage encoding.

- **Give the row its own schema wherever naming or representation differs**, and **reuse the field schemas** (ids, brands, checked numbers) so each rule is defined once.
- **Decode rows inside the repository.** A malformed row then fails at the storage boundary — before any service sees it — with a diagnostic that names the field and the rule.
- **Encode on the way in** with the same schema, so the write path cannot drift from the read path.

> **Example status — Contextual:** the block type-checks on its own; `selectGrantRows` stands for a query supplied by the application.

```ts
import { Effect, Schema } from "effect"

const EmployeeId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("EmployeeId")
)

// Empty text must not turn into a zero strike price.
const Price = Schema.NonEmptyString.pipe(Schema.decodeTo(Schema.BigDecimalFromString))

// The row is its own Encoded form: snake_case keys, integer booleans, exact numeric text.
const GrantRow = Schema.Struct({
  employeeId: EmployeeId, // the same field schema the API contract uses
  shares: Schema.Natural,
  strikePrice: Price,                // NUMERIC as text; never through a float
  cancelled: Schema.BooleanFromBit,   // 0 | 1 on disk, boolean in the domain
  grantedAt: Schema.DateFromString
}).pipe(
  Schema.encodeKeys({
    employeeId: "employee_id",
    strikePrice: "strike_price",
    grantedAt: "granted_at"
  })
)

declare const selectGrantRows: (
  employeeId: number
) => Effect.Effect<ReadonlyArray<unknown>>

// Decode inside the repository: a bad row fails here, naming the field and the rule.
const findGrants = Effect.fn("GrantRepository.findGrants")(
  function*(employeeId: typeof EmployeeId.Type) {
    const rows = yield* selectGrantRows(employeeId)
    return yield* Schema.decodeUnknownEffect(Schema.Array(GrantRow))(rows)
  }
)
```

`Schema.BigDecimalFromString` reads `""` as zero, so `Price` rejects empty text **before** conversion. The decimal parser rejects a scale beyond ±10,000 ([BigDecimal scale limits](../data/functional-toolkit#bigdecimal)); that is not a business rule about price, sign or allowed decimal places. Add those checks separately.

`Schema.Array(GrantRow)` gives a bad column a row index as well as a field path. Classify this `SchemaError` inside the repository. A malformed stored row is a storage problem, not an HTTP 400 for the client whose request happened to read it.

[SqlSchema](../interfaces/sql#sqlschema) wires this decoding into query helpers, and [Model](../data/schema-tooling#model) derives the select, insert, update, and JSON variants from one definition when the shapes differ only per operation.

## Encode outbound values deliberately

`Schema.Date` validates a runtime `Date`, but `Date` is not a JSON value. `Schema.toCodecJson(domainSchema)` derives a JSON-safe representation for supported values such as `Date`, `BigInt`, `Uint8Array`, maps, sets, classes, and `Option`. Compose that representation with `fromJsonString` when the carrier itself is JSON text.

> **Example status — Contextual:** this round-trips the `Grant` class above through JSON-safe data and JSON text.

```ts
import { Schema } from "effect"

const GrantJson = Schema.toCodecJson(Grant)
const GrantJsonText = Schema.fromJsonString(GrantJson)

declare const grant: Grant

// Domain Grant -> JSON string. Dates become canonical JSON-safe values.
const text = Schema.encodeUnknownSync(GrantJsonText)(grant)

// JSON string -> validated Grant instance.
const restored = Schema.decodeUnknownSync(GrantJsonText)(text)

console.log(restored instanceof Grant) // true
console.log(restored.recordedAt instanceof Date) // true
```

`GrantJson` encodes to **JSON values** (`typeof GrantJson.Encoded` is the broad `Schema.Json`); `GrantJsonText` encodes to **text**. If a framework serializes the response, give it the former result or you may send a quoted JSON string instead of an object. Native `JSON.stringify` alone cannot restore dates or class identity and throws on a plain `bigint`.

Custom declared types can attach a `toCodecJson` annotation. JSON Schema generation reuses that representation, keeping runtime serialization and published contracts aligned. A bare declaration without a `toCodecJson` or `toCodec` annotation still derives: JSON-native values can encode unchanged, while non-JSON values such as `URL` instances fail with `Expected JSON value`. JSON Schema generation emits an unconstrained `{}` for a bare declaration. Derivation alone does not prove a usable representation, so test the encode direction of every custom type.

## Adapt forms, query strings, config, and JSON

The domain Schema should not change just because the carrier changes. Derive a carrier codec around it.

For a search form, fields arrive as text. A repeated `tag` field may arrive as one string or many. Derive the StringTree codec, opt into singleton arrays, then wrap that codec for each carrier.

> **Example status — Runnable:** modern Node and browsers provide both Web-standard carrier classes.

```ts
import { Effect, Schema } from "effect"

const GrantSearch = Schema.Struct({
  employeeId: Schema.Int.check(Schema.isGreaterThan(0)),
  minimumShares: Schema.Natural.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  includeCancelled: Schema.Boolean,
  tag: Schema.Array(Schema.String)
})

const GrantSearchStringTree = Schema.toCodecArrayFromSingle(Schema.toCodecStringTree(GrantSearch))
const GrantSearchFromQuery = Schema.fromURLSearchParams(GrantSearchStringTree)
const GrantSearchFromForm = Schema.fromFormData(GrantSearchStringTree)

const query = new URLSearchParams("employeeId=42&includeCancelled=false&tag=rsu")

const form = new FormData()
form.set("employeeId", "42")
form.set("minimumShares", "1000")
form.set("includeCancelled", "false")
form.append("tag", "rsu")
form.append("tag", "option")

console.log(Schema.decodeSync(GrantSearchFromQuery)(query))
// { employeeId: 42, minimumShares: 0, includeCancelled: false, tag: ["rsu"] }
console.log(Schema.decodeSync(GrantSearchFromForm)(form))
// { employeeId: 42, minimumShares: 1000, includeCancelled: false, tag: ["rsu", "option"] }
```

`minimumShares` is **required in the result**. Omission selects `0`; `minimumShares=` and `minimumShares=oops` fail this StringTree decoder. A constructor default would not help a missing query parameter. Likewise, an unchecked HTML checkbox can be absent, not the string `"false"`; give it an explicit decoding default if omission means false. The same StringTree model powers `Config.schema`.

## Keep transformations reversible

A codec has a decode and an encode direction. A transformation that lowercases an email address on decode but cannot reconstruct the original spelling is not an isomorphism. That may be fine for an ingress-only parser, but it is a poor choice for a Schema later used to persist or round-trip the value.

Use `Schema.decodeTo(target, transformation)` for explicit two-way conversion. `SchemaTransformation.transform` is for total conversion; `SchemaGetter.transformEffect` is for a direction that may reject or needs a service. When a conversion is honestly decode-only — a digest, a lowercased lookup key — say so with `SchemaGetter.forbiddenEncoding` as the encode leg, so encoding fails with a clear issue instead of inventing a value. Test both directions for every custom transformation.

> **Example status — Runnable:** a two-way floating-point conversion, not a lossless codec over its full accepted domain.

```ts
import { Schema, SchemaTransformation } from "effect"

const DollarsFromCents = Schema.Int.pipe(
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform({
      decode: (cents) => cents / 100,
      encode: (dollars) => Math.round(dollars * 100)
    })
  )
)

const dollars = Schema.decodeUnknownSync(DollarsFromCents)(12_345)
const cents = Schema.encodeUnknownSync(DollarsFromCents)(dollars)

console.log(dollars, cents) // 123.45 12345
```

The sample round-trips, but `Schema.Int` alone does not make division and multiplication by 100 exact: `9_007_199_254_740_990` cents decodes to `90071992547409.9` and encodes back to `9_007_199_254_740_991`. In the other direction, `Schema.Finite` accepts fractional-cent values such as `1.234`, which encode to `123` cents and decode to `1.23`. Retain integer minor units throughout, or use `BigDecimal` with an appropriate string codec for exact decimal money. If using `number`, constrain and test both domains against the precision you promise; do not infer reversibility from the presence of both functions.

The same problem appears with time. `Schema.DurationFromMillis` can lose nanoseconds; `DurationFromNanos` preserves nanosecond counts but can't encode infinity. Pick the codec by the precision and range you promise ([Effect data types at the boundary](../data/schema-in-depth#7-effect-data-types-at-the-boundary)).

Official guide: [Schema Transformations](https://effect.website/docs/v4/schema/transformations) (it may still spell `transformEffect` as `transformOrFail`). The official guides track Effect's `main` branch rather than a specific tagged release, so where they differ, this page and the edition's tagged source win.

## Make error reporting a boundary concern

High-level Schema runners fail with `SchemaError`, whose `.issue` is a structured `SchemaIssue` tree. Keep that tree while code needs field paths or localization; format it only at the transport/UI edge.

> **Example status — Runnable:** a grant form has both a negative share count and an invalid date. Return paths the UI can attach to the corresponding fields.

```ts
import { Effect, Result, Schema, SchemaIssue } from "effect"

const GrantFields = Schema.Struct({
  shares: Schema.Natural,
  grantedAt: Schema.DateFromString
})

const decode = Schema.decodeUnknownEffect(GrantFields, {
  errors: "all",
  onExcessProperty: "error"
})
const format = SchemaIssue.makeFormatterStandardSchemaV1()

const result = await Effect.runPromise(Effect.result(decode({ shares: -1, grantedAt: "not-a-date" })))
if (Result.isFailure(result)) {
  console.log(format(result.failure.issue).issues)
  // [{ path: ["shares"], message: "Expected a value greater than or equal to 0" },
  //  { path: ["grantedAt"], message: "Expected a valid Date" }]
}
```

`Effect.result` lets the caller branch on the expected failure without catching defects. `errors: "all"` collects reachable issues, not every possible violation: malformed JSON prevents field parsing, and invalid fields can prevent a cross-field check. Leave `reportInput` off for sensitive data. Turning it on can put rejected values in **formatted messages**, not just the issue tree.

Do not catch a decoding failure and replace it with an arbitrary default unless compatibility policy explicitly permits that. `Schema.catchDecoding` is powerful precisely because it weakens the boundary.

Wording is a separate decision from structure. Put text that belongs to the contract on the schema (`message`, `expected`, `identifier`, `messageMissingKey`, `messageUnexpectedKey` — see [Custom error messages](../data/schema-in-depth#8-custom-error-messages)); put text that belongs to one UI, or translation keys, in the formatter's `leafHook` / `checkHook` ([SchemaIssue](../data/schema-tooling#schemaissue)).

### Keep "malformed" and "does not match" as different outcomes

Consider a payroll file. A line without `netCents` needs a format correction; a complete file whose lines don't add up needs reconciliation. Give callers two tags to route, not one “validation failed” string to parse.

> **Example status — Runnable:** the block defines both outcomes and the function that separates them.

```ts
import { Effect, Schema } from "effect"

class MalformedPayrollFile extends Schema.TaggedError<MalformedPayrollFile>()(
  "MalformedPayrollFile",
  { message: Schema.String }
) {}

class PayrollTotalsMismatch extends Schema.TaggedError<PayrollTotalsMismatch>()(
  "PayrollTotalsMismatch",
  { declaredCents: Schema.Int, actualCents: Schema.BigIntFromString }
) {}

const PayrollFile = Schema.Struct({
  declaredTotalCents: Schema.Int,
  lines: Schema.Array(
    Schema.Struct({ employeeId: Schema.NonEmptyString, netCents: Schema.Int })
  )
})

const acceptPayrollFile = Effect.fn("acceptPayrollFile")(function*(input: unknown) {
  // Outcome 1: not a payroll file at all. Fix the producer; do not retry.
  const file = yield* Schema.decodeUnknownEffect(PayrollFile)(input).pipe(
    Effect.mapError((error) => new MalformedPayrollFile({ message: error.message }))
  )

  // Outcome 2: a well-formed file whose content is wrong. A signal for finance.
  const actualCents = file.lines.reduce((sum, line) => sum + BigInt(line.netCents), 0n)
  if (actualCents !== BigInt(file.declaredTotalCents)) {
    return yield* new PayrollTotalsMismatch({
      declaredCents: file.declaredTotalCents,
      actualCents
    })
  }
  return file
})

const mismatch = await Effect.runPromise(Effect.result(acceptPayrollFile({
  declaredTotalCents: 0,
  lines: [
    { employeeId: "e1", netCents: Number.MAX_SAFE_INTEGER },
    { employeeId: "e2", netCents: 2 }
  ]
})))
if (mismatch._tag === "Failure" && mismatch.failure._tag === "PayrollTotalsMismatch") {
  console.log(mismatch.failure.actualCents) // 9007199254740993n
}
```

**The sum of safe integers need not be safe.** A `number` sum could round, and `Schema.Int` on the mismatch error could throw during construction instead of returning the typed error. Accumulate as `bigint`; `BigIntFromString` accepts that domain value at construction and writes decimal text on encode. A file with no lines and a declared zero still succeeds.

Official guides: [Error Messages](https://effect.website/docs/v4/schema/error-messages), [Error Formatters](https://effect.website/docs/v4/schema/error-formatters).

## Derive tooling from the same contract

The same Schema can produce more than a decoder:

- `Schema.toJsonSchemaDocument` for *value* contracts: config validation, structured-output prompts, cross-language codegen of a payload;
- `Arbitrary.schema` (from `effect/Arbitrary`) for generated test inputs;
- `Schema.toEquivalence` for domain-aware equality;
- `Schema.toFormatter` for readable values;
- `Schema.toIso` for an optic between a Schema value and its isomorphic representation;
- `Schema.toStandardSchemaV1` for Standard Schema consumers.

Annotations such as title, description, examples, and constraints should live on the definition that owns them. Derived artifacts then change together instead of drifting as parallel documents.

**Derive each artifact from the model that owns its facts.** A value schema knows a shape; it does not know methods, paths, parameter locations, status codes, per-endpoint errors, security, or media types. Those live on the assembled `HttpApi`, so the OpenAPI document is projected from it with [`OpenApi.fromApi`](../interfaces/http-api#openapi), which reuses your schemas for the payload parts. JSON Schema describes the `Encoded` side, is open to extra properties by default, and names `$defs` after `identifier` annotations — see [JsonSchema](../data/schema-tooling#jsonschema).

> **Example status — Contextual:** it uses `CreateGrantRequest` from the first example. Generation uses Effect's native `Arbitrary` module; there is no `fast-check` bridge.

```ts
import { Arbitrary, Effect, Schema } from "effect"

const jsonSchema = Schema.toJsonSchemaDocument(CreateGrantRequest)
const equivalent = Schema.toEquivalence(CreateGrantRequest)
const arbitrary = Arbitrary.schema(CreateGrantRequest)

console.log(jsonSchema.schema)
console.log(equivalent(
  { employeeId: 42 as EmployeeId, shares: 10, grantedAt: new Date(0) },
  { employeeId: 42 as EmployeeId, shares: 10, grantedAt: new Date(0) }
))

// checkEffect returns a structured result instead of throwing on falsification.
const generationCheck = Arbitrary.checkEffect(arbitrary, Schema.is(CreateGrantRequest), { runs: 100 }).pipe(
  Effect.map((result) => result._tag === "Passed" ? "ok" : Arbitrary.formatCheckFailure(result))
)
```

The example shows default generation. To publish the same closed object the request decoder enforces, pass `{ onExcessProperty: "error" }` to `toJsonSchemaDocument` too. JSON Schema describes the canonical JSON shape, not executable transformations. The generator samples decoded `Type` values, not incoming requests; checking those samples does not exercise JSON parsing.

## Evolve persisted and wire schemas safely

Once encoded values are persisted or exchanged with another process, the `Encoded` side is a durable contract. Treat changes differently:

- Adding a required field breaks old data unless decoding supplies a deliberate default.
- Renaming a key requires a compatibility transformation or migration.
- Changing a tag, representation identifier, or union discriminant changes dispatch.
- Tightening a check can make previously valid stored values unreadable.
- Changing only the in-memory `Type` may still change encoding if a transformation changes.

**Read both shapes, write only the new one.** Decode both union members to the same `Type`. Putting the new member first gives it priority, but is not a guarantee: if that encoder fails, another branch can succeed. Disable the legacy encoder with `SchemaGetter.forbiddenEncoding`. Test a historical input and the exact value written on its next save.

> **Example status — Runnable:** legacy rows stored whole dollars as a JSON number; current rows store exact decimal text.

```ts
import { BigDecimal, Schema, SchemaGetter } from "effect"

const LegacyWholeDollars = Schema.Int.pipe(
  Schema.decodeTo(Schema.BigDecimal, {
    decode: SchemaGetter.transform((dollars: number) => BigDecimal.fromBigInt(BigInt(dollars))),
    encode: SchemaGetter.forbiddenEncoding // the old form is read, never written
  })
)

const DecimalText = Schema.NonEmptyString.pipe(Schema.decodeTo(Schema.BigDecimalFromString))
const StoredSalary = Schema.Union([DecimalText, LegacyWholeDollars])

const SalaryRow = Schema.Struct({ employeeId: Schema.NonEmptyString, baseSalary: StoredSalary })

const legacy = Schema.decodeUnknownSync(SalaryRow)({ employeeId: "e-1", baseSalary: 185000 })
const current = Schema.decodeUnknownSync(SalaryRow)({ employeeId: "e-1", baseSalary: "185000.50" })

console.log(Schema.encodeUnknownSync(SalaryRow)(legacy))  // { employeeId: "e-1", baseSalary: "185000" }
console.log(Schema.encodeUnknownSync(SalaryRow)(current)) // { employeeId: "e-1", baseSalary: "185000.5" }
```

For a renamed key, keep the wire name stable with [`Schema.encodeKeys`](../data/schema#3-structs-the-workhorse) while the domain name changes, or accept both shapes with the same union technique during a migration window. Use `withDecodingDefaultKey` for a genuine backward-compatible default, not to hide corrupt input. For long-lived persisted schema descriptions, use [SchemaRepresentation](../data/schema-tooling#schemarepresentation) with stable identities and the required revivers. For SQL table evolution, pair schema changes with [Migrator](../interfaces/sql#migrator) rather than hoping runtime decoding performs a database migration.

## Runnable capstone: request to domain to JSON and back

The capstone decodes a request, applies domain policy, constructs a domain class, encodes it through the canonical JSON codec, and restores the class. It uses `Clock` so time remains controllable in tests.

> **Example status — Runnable:** copy the block into a TypeScript file and run it with Node 26+.

```ts
import { Clock, Effect, Schema } from "effect"

const EmployeeId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("CapstoneEmployeeId")
)

const Request = Schema.Struct({
  employeeId: EmployeeId,
  shares: Schema.Natural,
  grantedAt: Schema.DateFromString
})

class Grant extends Schema.Class<Grant>("handbook/SchemaCapstoneGrant")({
  key: Schema.String,
  employeeId: EmployeeId,
  shares: Schema.Natural,
  grantedAt: Schema.Date,
  recordedAt: Schema.Date
}) {}

class EmptyGrant extends Schema.TaggedError<EmptyGrant>()("EmptyGrant", {
  employeeId: EmployeeId
}) {}

const RequestJsonText = Schema.fromJsonString(Request)
const GrantJsonText = Schema.fromJsonString(Schema.toCodecJson(Grant))

const accept = Effect.fn("Grant.accept")(function*(text: string) {
  const request = yield* Schema.decodeEffect(RequestJsonText)(text, { onExcessProperty: "error" })
  if (request.shares === 0) {
    return yield* new EmptyGrant({ employeeId: request.employeeId })
  }
  const recordedAt = new Date(yield* Clock.currentTimeMillis)
  return new Grant({
    key: `${request.employeeId}:${request.grantedAt.toISOString()}`,
    employeeId: request.employeeId,
    shares: request.shares,
    grantedAt: request.grantedAt,
    recordedAt
  })
})

const program = Effect.gen(function*() {
  const grant = yield* accept(`{
    "employeeId": 42,
    "shares": 4000,
    "grantedAt": "2026-08-12T10:00:00.000Z"
  }`)
  const stored = yield* Schema.encodeEffect(GrantJsonText)(grant)
  const restored = yield* Schema.decodeEffect(GrantJsonText)(stored)
  return {
    stored,
    classRestored: restored instanceof Grant,
    sameInstant: restored.grantedAt.getTime() === grant.grantedAt.getTime()
  }
})

console.log(await Effect.runPromise(program))
```

## Test the contract in both directions

The happy path should restore a `Grant` with the server's timestamp. Also try an extra `recordedAt` in `accept` (`SchemaError`), zero shares (`EmptyGrant`) and negative shares (`SchemaError`). Test those cases through `accept`, not just a standalone decoder: the excess-key option and policy live at the call site.

> **Example status — Contextual:** it tests the capstone definitions with `@effect/vitest` and virtual time.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Result, Schema } from "effect"
import { TestClock } from "effect/testing"

it.effect("round-trips an accepted grant", () =>
  Effect.gen(function*() {
    yield* TestClock.setTime(new Date("2026-08-12T12:00:00.000Z").getTime())
    const grant = yield* accept(
      `{"employeeId":42,"shares":4000,"grantedAt":"2026-08-12T10:00:00.000Z"}`
    )
    const text = yield* Schema.encodeUnknownEffect(GrantJsonText)(grant)
    const restored = yield* Schema.decodeUnknownEffect(GrantJsonText)(text)

    assert.isTrue(restored instanceof Grant)
    assert.strictEqual(restored.recordedAt.toISOString(), "2026-08-12T12:00:00.000Z")
  }))

it("rejects malformed boundary data", () => {
  const result = Schema.decodeUnknownResult(RequestJsonText)(
    `{"employeeId":0,"shares":-1,"grantedAt":"not-a-date"}`,
    { errors: "all" }
  )
  assert.isTrue(Result.isFailure(result))
})
```

### Assert the law that actually holds

The claim a codec makes is about round trips, and three different laws hide under that name:

| Law | Holds when | Notes |
| --- | --- | --- |
| `decode(encode(t))` is equivalent to `t` | encoding loses nothing | compare under a *named* equivalence — `Equal.equals` for `Schema.Class` values, or `Schema.toEquivalence(schema)` — never `===`, because decoding builds fresh instances |
| `encode(decode(e))` equals `e` | decoding does not normalize | false for trimming, URL canonicalization, timestamp precision, legacy-form upgrades; do not demand it there |
| **Stability after the first pass**: with `first = decode(encode(t))`, `decode(encode(first))` is equivalent to `first` | normalization is deterministic and idempotent | catches repeated drift, not loss on the first pass. A decode-only codec or a fresh timestamp default on an omitted key need not satisfy it. |

> **Example status — Runnable:** a property over schema-derived values; `checkEffect` returns a structured result instead of throwing.

```ts
import { Arbitrary, Effect, Equal, Schema } from "effect"

class ReviewLink extends Schema.Class<ReviewLink>("handbook/ReviewLink")({
  employeeId: Schema.NonEmptyString,
  portal: Schema.URLFromString,
  openedAt: Schema.DateTimeUtcFromString
}) {}

const roundTrip = (value: ReviewLink) =>
  Schema.decodeUnknownSync(ReviewLink)(Schema.encodeSync(ReviewLink)(value))

const stableAfterFirstPass = Arbitrary.checkEffect(
  Arbitrary.schema(ReviewLink),
  (sample) => {
    const first = roundTrip(sample)
    const second = roundTrip(first)
    return Equal.equals(first, second) // true, while first === second is false
  },
  { runs: 100, seed: 11 }
).pipe(
  Effect.map((result) => result._tag === "Passed" ? "ok" : Arbitrary.formatCheckFailure(result))
)

console.log(await Effect.runPromise(stableAfterFirstPass)) // ok
```

An arbitrary can generate `0` or `false`, but you still need named **wire fixtures** to prove that omission selects a default, a present falsy value survives, and a malformed value fails. Keep one row per historical format. Record the seed and the shrunk counterexample when a property fails. See [Testing schemas with TestSchema](../data/schema-tooling#testing-schemas-with-testschema) for the per-requirement test table.

## Operational checklist

- Write down the carrier and the domain `Type`; choose a Codec when they differ.
- Decode unknown input once at ingress and never recover trust with a cast.
- Choose the excess-property policy per boundary (`"ignore"` strips, `"error"` rejects), pass it at the call site, and test it; use the same choice for generated JSON Schema.
- Inside an Effect, decode with `decodeUnknownEffect`; a throwing decoder wrapped in `Effect.sync` turns bad input into a defect.
- Keep "malformed input" and "valid input that does not match" as separately tagged outcomes.
- Use `Finite`, integer/range checks, and brands where the domain is narrower than JavaScript's primitive.
- Keep local shape validation in Schema and stateful business policy in services.
- Model request/update/select variants explicitly; do not make one giant optional DTO serve every operation.
- Give a stored row its own encoded form, reuse the field schemas, and decode rows inside the repository.
- Encode outbound and persisted values through the Schema rather than raw `JSON.stringify`.
- Derive a canonical JSON or StringTree codec for non-native values.
- Preserve `SchemaIssue` until the UI/transport boundary chooses a formatter.
- Enable all-errors and rejected-input reporting only where their detail is useful and safe.
- Annotate the owning Schema so JSON Schema, docs, generators, and errors share metadata.
- Test decode, encode, and the round-trip law you promise independently, including representative old stored values.
- Test every default three ways: omitted, explicit falsy, explicit invalid.
- Treat the encoded side of an API, RPC, event, or persisted value as a versioned contract.

The central rule is simple: **unknown data becomes trustworthy only by decoding, and domain data becomes portable only by encoding. One Schema should own both directions.**
