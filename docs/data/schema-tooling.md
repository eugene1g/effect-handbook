# Schema Tooling & Internals

The modules behind [Schema](schema): the AST every schema compiles to, the parser and its ahead-of-time and JIT compilers, getters and transformations as plain data, schema representations, the issue tree and `SchemaError`, JSON Schema and Standard Schema adapters, JSON Patch and Pointer, data models, and `TestSchema`. Most applications use these indirectly; read a section when you generate artifacts from schemas, write tooling, or need to understand a failure at the issue level.

## SchemaAST

`effect/SchemaAST` — stable

The introspectable tree behind every schema. Each `Schema` has an `.ast`: a discriminated-union node (`String`, `Number`, `Literal`, `Objects`, `Arrays`, `Union`, `Suspend`, `Declaration`, …) carrying checks, annotations, encoding links, and parse context. This layer makes derivation possible — JSON Schema, arbitraries, equivalence, and the parser all read the AST.

**Mental model.** The AST is the compiler's IR for schemas. A transformation is an encoding link on a node; a refinement is a check on a node; `toType`/`toEncoded`/`flip` are tree rewrites. The `_tag` on every node plus `is*` guards (`isObjects`, `isUnion`, `isString`, …) support tree walking.

```ts
import { Schema, SchemaAST } from "effect"

const Employee = Schema.Struct({
  name: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
})

// Every schema exposes its AST node.
const ast = Employee.ast
console.log(ast._tag) // "Objects"

// Walk it: list the field keys and the tag of each field's AST.
if (SchemaAST.isObjects(ast)) {
  for (const ps of ast.propertySignatures) {
    console.log(ps.name, ps.type._tag) // "name" "String", "level" "Number"
  }
}

// Resolve annotations off any node without touching the Schema wrapper.
const title = SchemaAST.resolveTitle(Schema.String.annotate({ title: "Name" }).ast)
```

**Choose a side before walking.** To build an input form, inspect `SchemaAST.toEncoded(schema.ast)` and use `SchemaAST.isOptional` on each field node. A decoding default can make a key optional there but required in `SchemaAST.toType(schema.ast)`. Read metadata with `resolve`, `resolveAt`, `resolveTitle`, `resolveDescription` or `resolveIdentifier`; for changes prefer schema-level `.annotate`, `.check` and `Schema.decodeTo`.

`SchemaAST` and `SchemaIssue` nodes and `SchemaTransformation` models are **structural instance interfaces**: `new` and `instanceof` work, but the constructor's `prototype` is not part of the TypeScript API. Accept `SchemaAST.AST` and narrow with the `is*` guards. `SchemaAST.Context.constructorDefault` holds the constructor-default `Effect` directly, not a `SchemaAST.Link`. [SchemaGetter](#schemagetter) is a tagged union without a constructor.

**Reach for it when** building tooling on top of schemas: custom JSON-Schema dialects, schema-driven UI generation, schema linters, or any code that reasons about a schema's structure rather than just runs it.

## SchemaParser

`effect/SchemaParser` — stable

`SchemaParser.decodeUnknownEffect(S)` exposes a raw `SchemaIssue.Issue` on failure. `Schema.decodeUnknownEffect(S)` wraps it in `SchemaError`. Use the former inside a custom parser so you can add a path to the child issue; use the latter at an application boundary.

**Timing matters.** Synchronous parsing can happen when you apply the decoder, returning an already completed `Exit`. If the work itself must be deferred or repeated on each run, use `Effect.suspend(() => decode(input))`.

```ts
import { Effect, Schema, SchemaIssue, SchemaParser } from "effect"

// The HRIS wraps paginated results in an envelope: { data: T }.
interface Page<A> { readonly data: A }
const isPage = (u: unknown): u is Page<unknown> =>
  typeof u === "object" && u !== null && "data" in u

// A custom container codec: use SchemaParser to decode the inner schema.
const Page = <A extends Schema.Top>(item: A) =>
  Schema.declareConstructor<Page<A["Type"]>, Page<A["Encoded"]>>()(
    [item],
    ([itemCodec]) => (u, ast, options) => {
      if (!isPage(u)) return Effect.fail(new SchemaIssue.InvalidType(ast, u, options))
      return Effect.mapBoth(
        SchemaParser.decodeUnknownEffect(itemCodec)(u.data, options),
        {
          onSuccess: (data) => ({ data }),
          onFailure: (issue) => new SchemaIssue.Pointer(["data"], issue)
        }
      )
    }
  )

const EmployeePage = Page(Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String
}))
```

`Schema.is(schema)` (type predicate) and `Schema.asserts(schema, input)` (TypeScript assertion) check the **decoded side**. Neither turns a string into a date or strips extra keys from the original object. Decode and use the result when you need a projected value.

```ts
import { Schema } from "effect"

const Rating = Schema.Literals(["exceeds", "meets", "below"])
const isRating = Schema.is(Rating)
isRating("exceeds") // true, and narrows to the rating union

const input: unknown = "meets"
Schema.asserts(Rating, input) // throws if not a rating; otherwise narrows
input.toUpperCase()
```

Parsers look up each exact AST in a shared decoder registry. By default that entry is the interpreter; [SchemaJITCompiler](#schemajitcompiler) and [SchemaAOTCompiler](#schemaaotcompiler) can install compiled entries behind the same API.

**Reach for it when** writing a custom `declare` codec and needing to decode/encode inner schemas, or building a low-level tool that wants the raw `Effect<A, Issue>` traversal. Day to day, call through `Schema`.

## SchemaCompiler

`effect/schema/SchemaCompiler` — unstable

The shared registry that maps an exact `SchemaAST.AST` to a `CompiledDecoder`: a required `decodeEffect` (complete decoding with detailed issues) plus optional `is`, `decode`, `make`, and `makeEffect` operations. The JIT and AOT compilers are both clients of this registry; `SchemaCompiler.set(ast, decoder)` is the manual entry point, and `SchemaCompiler.invalid` / `SchemaCompiler.missing` are the sentinels a fast path returns for "rejected, ask the detailed decoder" and "no value produced".

**Mental model.** Cache parser implementations by AST identity, not parse results. `decode` must honor parse options; `invalid` triggers `decodeEffect` to produce diagnostics. A boolean `false` from `is` needs no replay. Construction uses `make` and falls back to `makeEffect`, not decoding. Omit a fast path if replay could repeat observable work.

```ts
import { Effect, Schema, SchemaIssue } from "effect"
import { SchemaCompiler } from "effect/schema"

const Draft = Schema.Literal("draft")

// Minimal example: leave the missing-key decision to the parent and preserve
// reportInput on failures. A present undefined is not a missing key.
SchemaCompiler.set(Draft.ast, {
  decode: (input) => input === "draft" ? input : SchemaCompiler.invalid,
  decodeEffect: (input, options) =>
    input === SchemaCompiler.missing || input === "draft"
      ? Effect.succeed(input)
      : Effect.fail(new SchemaIssue.InvalidType(Draft.ast, input, options))
})
```

`set` replaces an earlier entry for the same AST, but parser functions that have already resolved an entry keep it. `SchemaAST.toType` and `SchemaAST.flip` (for encoding) can produce separate keys for a transformation, but can return the original node for an untransformed schema.

**Reach for it when** you are writing a compiler or an integration that supplies decoders for specific ASTs. Application code normally goes through `SchemaJITCompiler` or `SchemaAOTCompiler` instead; a hand-written entry that disagrees with its schema silently changes what decodes.

## SchemaJITCompiler

`effect/schema/SchemaJITCompiler` — unstable

Generates decoder source for a schema at runtime and installs it through `new Function`. Two entry points: the side-effect import `effect/schema/SchemaJITCompiler/enable` compiles every schema lazily on first use, and `SchemaJITCompiler.enable(schema.ast)` compiles one schema and its parsing dependencies.

**Mental model.** A drop-in accelerator for the same parser. Operations compile lazily on first use; checks, transformations, and defaults are never executed at installation. Validators, structs, and homogeneous arrays get generated code; most transformations and all middleware still run through the interpreter, with compiled children.

```ts
import { Schema } from "effect"
import { SchemaJITCompiler } from "effect/schema"

const PayrollLine = Schema.Struct({
  employeeId: Schema.NonEmptyString,
  grossCents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  costCenters: Schema.Array(Schema.String)
})

// Selective: enable before the first decode of this schema anywhere in the process.
SchemaJITCompiler.enable(PayrollLine.ast)

const decodeLine = Schema.decodeUnknownSync(PayrollLine) // same API, same issues on failure

// Global alternative, as the entrypoint's first import:
// import "effect/schema/SchemaJITCompiler/enable"
```

Measure first-use cost and steady-state decoding separately, on representative valid **and invalid** inputs. Where dynamic function construction is blocked (for example, a Content Security Policy without `'unsafe-eval'`), compilation falls back to interpretation. Enable **before first use**: a parser function that has already run keeps its interpreted entry, while one created but not yet called picks up the compiled entry.

Keep checks and input property getters pure and deterministic: a failed fast path can replay validation to obtain diagnostics. Do not use proxies or rely on how often a predicate runs. AOT has the same constraint.

**Reach for it when** profiling shows schema decoding on a hot path (high-volume ingestion, large payload arrays) in a runtime that allows `new Function`. Leave it off otherwise; results do not change, only speed.

## SchemaAOTCompiler

`effect/schema/SchemaAOTCompiler` — unstable

The build-time twin of the JIT compiler. `SchemaAOTCompiler.compile(targets)` returns the source of a static JavaScript module whose `install(asts)` export registers the generated decoders, so no code is constructed at runtime. The companion entrypoint `effect/schema/SchemaAOTCompiler/Build` exposes `build(options)`, which loads your schema modules, compiles their **direct** `Schema` exports, and writes a module that installs itself when imported. It needs `FileSystem` and `Path` and fails with `BuildError` or `PlatformError`.

**Mental model.** JIT output frozen into a file. Operations are opt-in per build (`"decode"` by default; add `"encode"`, `"is"`, `"make"`); anything not generated falls back to the interpreter.

```ts
import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { build } from "effect/schema/SchemaAOTCompiler/Build"

// A build script: compile the schemas exported by the payroll module.
declare const loadPayrollSchemas: () => Promise<unknown> // () => import("./payroll/schemas.ts")

const writeAotModule = build({
  modules: { "./payroll/schemas.ts": loadPayrollSchemas },
  baseUrl: new URL("../src/", import.meta.url),
  outFile: "src/generated/schemas.aot.js",
  operations: ["decode", "encode"]
}).pipe(
  Effect.tap(({ schemas }) => Effect.log(`compiled ${schemas} schemas`)),
  Effect.provide(NodeServices.layer)
)

// Application entrypoint, before any schema is used:
// import "./generated/schemas.aot.js"
```

The generated module installs and decodes with `globalThis.Function` blocked. Benchmark the actual workload rather than assuming a performance equivalence with JIT. Regenerate the file whenever a schema definition or the Effect version changes; installation trusts that the ASTs match what was compiled. Installing a generated module replaces the entries of the schemas it targeted, but keeps a compiled decoder already installed for a dependency it merely reaches, such as a nested schema compiled by an earlier module; target that dependency explicitly to replace it. Bundler configurations that mark modules side-effect free must keep the generated import.

**Reach for it when** you want compiled decoders where `new Function` is unavailable (strict CSP, locked-down runtimes) or you want no code generation at startup. It trades a build step and a regenerate-on-change rule for that.

## SchemaGetter

`effect/SchemaGetter` — stable

A `Getter<T, E, R>` is one direction of a conversion: takes an optional encoded value and returns an optional decoded value, possibly failing with an issue or requiring services. Getters are the atoms of the v4 transformation model.

**Mental model.** A validating, possibly-effectful `map` for one leg of a codec. Built-in getters: `transform` (pure map), `transformEffect` (map that can reject or use services), `forbiddenEncoding` (the encode leg of a decode-only conversion), `transformOptional` (operate on the `Option` of presence — key to optional-field migrations), `checkEffect` (async validation), `passthrough`/`required`/`omit`, and ready-made conversions `String()`, `Number()`, `trim()`, `parseJson()`, `encodeBase64()`. The text-encoding getters `encodeBase64`, `encodeBase64Url`, `encodeHex`, and `encodeUriComponent` fail with `SchemaIssue.InvalidValue` ("a well-formed Unicode string") when the string being encoded contains an unpaired UTF-16 surrogate, so `Schema.StringFromBase64` and its siblings report such text as an encoding issue instead of corrupting it or throwing. When a getter must see a missing value *and* run an Effect, use `transformOptionalEffect((option, parseOptions) => Effect<Option>)`.

**Getters are data, operated on by functions.** A `Getter` is a tagged union (`Passthrough`, `Transform`, `TransformOptional`, `TransformEffect`, `TransformOptionalEffect`) whose values expose only `pipe`. Chain and run them with the dual functions `SchemaGetter.map`, `SchemaGetter.compose`, and `SchemaGetter.run` (there are no `getter.map`, `getter.compose`, or `getter.run` members, no public `new SchemaGetter.Getter(...)` constructor, and no `SchemaGetter.onSome` / `onNone` — use `transformEffect` for present values and `transformOptionalEffect` when the missing case matters).

```ts
import { Effect, Option, SchemaGetter } from "effect"

// Normalize a department code. This maps text; a schema still has to validate it.
const department = SchemaGetter.trim().pipe(
  SchemaGetter.compose(SchemaGetter.transform((code: string) => code.toUpperCase())),
  SchemaGetter.map((code) => `dept:${code}`)
)

// Run a getter outside a schema (tests, tooling). The result is always an Effect of an Option.
const decoded = SchemaGetter.run(department, Option.some(" eng "), {})
const value = Effect.runSync(decoded) // Option.some("dept:ENG")
```

```ts
import { Option, Schema, SchemaGetter } from "effect"

// transformOptional is how v4 expresses optionalToRequired/requiredToOptional.
// Here: a missing managerId decodes to null (a top-level exec), and null encodes
// back to "missing".
const orgEntry = Schema.Struct({
  managerId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).pipe(
    Schema.decodeTo(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))), {
      decode: SchemaGetter.transformOptional(Option.orElseSome(() => null)),
      encode: SchemaGetter.transformOptional(Option.filter((value) => value !== null))
    })
  )
})

// Ready-made getters keep transformations terse. Normalize a pasted employee name.
const TrimmedName = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.trim(),
    encode: SchemaGetter.passthrough()
  })
)
```

**Effectful filters.** Ordinary checks are synchronous and service-free. For a preliminary availability check, use a same-type transformation whose decode leg is `SchemaGetter.checkEffect(f)`. `f(value, options)` returns an Effect that **succeeds** with `undefined` / `true` to pass, or with a message string or filter issue to fail. Its error channel is `never`; services are tracked in `DecodingServices`. Use an Effect runner to provide them. A successful lookup does not reserve the code: enforce uniqueness at write time too.

```ts
import { Effect, Schema, SchemaGetter } from "effect"

declare const isCodeTaken: (code: string) => Effect.Effect<boolean>

const FreeCostCenterCode = Schema.NonEmptyString.pipe(
  Schema.decode({
    decode: SchemaGetter.checkEffect((code: string) =>
      Effect.map(isCodeTaken(code), (taken) => (taken ? "cost-center code is already used" : undefined))
    ),
    encode: SchemaGetter.passthrough()
  })
)
```

**Reach for it when** defining a transformation and needing the decode or encode leg — especially for optional-field gymnastics (`transformOptional`), async checks (`checkEffect`), or built-in string/binary/JSON conversions.

## SchemaTransformation

`effect/SchemaTransformation` — stable

A `Transformation<T, E>` bundles both directions of a conversion — decode (E → T) and encode (T → E) — into one reusable value. Passed as the second argument to `decodeTo` when a clean two-way mapping exists.

**Mental model.** A named codec-fragment. Prebuilts: `transform`/`transformEffect` constructors plus `trim`, `toLowerCase`, `capitalize`, `numberFromString`, `dateFromString`, `optionFromNullOr`, `fromJsonString`, `uint8ArrayFromBase64String`. These are how `Schema.Trim`, `Schema.DateFromString`, etc. are defined internally. At the public schema level use `Schema.fromJsonString(inner, { reviver?, replacer?, space? })`; the old `Schema.UnknownFromJsonString` constant is internal.

```ts
import { Schema, SchemaTransformation } from "effect"

// The HRIS stores one or more department codes, not general CSV. Exclude
// empty elements and commas so joining and splitting are inverses.
const Code = Schema.String.check(Schema.isPattern(/^[a-z]+$/))
const DepartmentIds = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(Code).check(Schema.isMinLength(1)),
    SchemaTransformation.transform({
      decode: (text): ReadonlyArray<string> => text.split(","),
      encode: (codes) => codes.join(",")
    })
  )
)

Schema.decodeUnknownSync(DepartmentIds)("eng,design,ops") // ["eng", "design", "ops"]
Schema.encodeSync(DepartmentIds)(["eng", "ops"])          // "eng,ops"
Schema.encodeOption(DepartmentIds)(["eng,ops"])           // None: not a single code

// Normalization instead: capitalize the first character on decode.
const TitleCased = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isCapitalized()), SchemaTransformation.capitalize())
)
```

**Ready-made codecs, so you do not rebuild them:** text — `Schema.Trim`, `StringFromBase64`, `StringFromBase64Url`, `StringFromHex`, `StringFromUriComponent`; numbers — `FiniteFromString`, `NumberFromString`, `BigIntFromString`, `BigDecimalFromString`; bytes — `Uint8ArrayFromBase64`, `Uint8ArrayFromHex`; time and web — `DateFromString`, `DateFromMillis`, `DateTimeUtcFromString`, `DateTimeUtcFromMillis`, `URLFromString`. Case codecs are assembled the way `TitleCased` is above: a checked target (`Schema.isLowercased()`, ...) plus `SchemaTransformation.toLowerCase()`, `toUpperCase()`, `capitalize()`, or `uncapitalize()`; `snakeToCamel()` serves key and identifier conversion.

**Composing and wrapping.** Chain two transformations with the dual `SchemaTransformation.composeTransformation(first, second)` or `first.pipe(SchemaTransformation.composeTransformation(second))`: decoding runs `first` then `second`, encoding runs them in reverse. There is no `first.compose(second)` method. Pair two existing getters with `SchemaTransformation.makeTransformation({ decode, encode })`. `Transformation` and `Middleware` values are `Pipeable`.

```ts
import { Schema, SchemaTransformation } from "effect"

// Normalize a pasted work email: trim, then lowercase, as one reusable two-way step.
const normalizeEmail = SchemaTransformation.trim().pipe(
  SchemaTransformation.composeTransformation(SchemaTransformation.toLowerCase())
)

const WorkEmail = Schema.String.pipe(Schema.decode(normalizeEmail))
const email = Schema.decodeUnknownSync(WorkEmail)("  Ada.Lovelace@Example.COM ") // "ada.lovelace@example.com"
```

**Reach for it when** a transformation has a clean, symmetric decode/encode pair and you want it as a single reusable value, or when a library prebuilt covers the case.

## SchemaRepresentation

`effect/SchemaRepresentation` — stable

A compiler and persistence pipeline for schema structure. A live `Document` holds a representation root plus shared references; unlike persisted JSON, it may still contain runtime compiler callbacks and non-JSON annotation values. `toJson` is the explicit storage/transport boundary.

**A representation describes the encoded shape, not the executable codec.** `Schema.toRepresentation(Schema.FiniteFromString)` describes a string. Rebuilding that representation accepts `"abc"` unchanged; it does not reproduce the conversion to a finite number. Keep the original codec for domain decoding. Passing a type argument to `Schema.make` restates your assumption about an AST, not proof of that type.

**Mental model.** Lower a schema with `Schema.toRepresentation(schema)` (or its AST with `SchemaRepresentation.toRepresentation(ast)`), then choose a branch: persist with `toJson`; compile to JSON Schema with `toJsonSchemaDocument`; or pass `document.representation` and `document.references` to [Codegen](#codegen) to generate TypeScript. Multiple roots use `toRepresentations`, sharing one reference environment; `toMultiDocument` wraps a single document in that multi-root shape.

```ts
import { Schema, SchemaRepresentation } from "effect"

const CompBand = Schema.Struct({ level: Schema.Int, salaryMid: Schema.Int })

// The live representation is the compiler input.
const document = Schema.toRepresentation(CompBand)

// Persistence is explicit. Non-JSON annotations are omitted.
const persisted = SchemaRepresentation.toJson(document)
const restoredDocument = SchemaRepresentation.fromJson(persisted)

// Rebuild a runtime schema (typed as Schema.Top), then restate its static type.
// Every check and declaration needs its reviver; Schema.Int carries isInt.
const restored = SchemaRepresentation.fromRepresentation(restoredDocument, {
  revivers: [SchemaRepresentation.isIntReviver]
})
const RestoredCompBand = Schema.make<Schema.Codec<typeof CompBand.Type>>(restored.ast)
Schema.decodeUnknownSync(RestoredCompBand)({ level: 5, salaryMid: 190_000 })

// Compile the same document to JSON Schema.
const jsonSchema = SchemaRepresentation.toJsonSchemaDocument(document)
```

`fromRepresentation(document, { revivers })` reconstructs a runtime schema; no declaration/check revivers are installed implicitly, not even for `Schema.Int` (`isIntReviver`) — schemas such as `Schema.SemVer`, `Schema.SemVerRange`, `Schema.Rational`, and the `Schema.isAscii` check need their revivers (`SemVerReviver`, `SemVerRangeReviver`, `RationalReviver`, `isAsciiReviver`) passed explicitly, and a missing one fails with `Missing reviver for <id>`. The multi-root twin is `fromRepresentations`. Persisted documents using an older representation format are not wire-compatible; regenerate them or perform an explicit migration before loading them with the current pipeline. That includes older documents containing a `oneOf` union, whose mode now lives at `{ options: { mode: "oneOf" } }` (`SchemaAST.Union.options?.mode`, not a top-level field); the public `Schema.Union(members, { mode })` call is unaffected. Importing external JSON Schema patterns also requires an explicit trust choice: the default is to reject them, `{ patterns: "apply" }` evaluates patterns from a trusted document, and `{ patterns: "ignore" }` knowingly weakens validation.

> **Migration:** `SchemaRepresentation.toCodeDocument`, `CodeDocument`, `Artifact`, and `makeCode` were removed. Generate source with `Codegen.Module.addSchemas` and `print` ([Codegen](#codegen)); where you called `makeCode(runtime, Type)`, build the `{ runtime, Type }` object directly. Built-in schemas no longer carry a `toCode` annotation, so read generated code from `Codegen` instead of from `annotations.toCode`.

**Reach for it when** you need code generation, JSON Schema compilation/import, or a deliberately persisted schema representation with shared references.

## Codegen

`effect/Codegen` — experimental

A mutable builder for TypeScript source modules, and the generator that turns schema representations into source. A `Codegen.Module` hands out **bindings** — references to declarations or imports whose printed names are settled only when the module prints — so generated names never collide, imports get aliased when needed, and declarations come out in dependency order. Compose snippets with the `` Codegen.code`...` `` template tag and `Codegen.join`; raw strings are emitted unchanged, and the builder does not parse arbitrary source.

**Mental model.** `addSchemas({ Name: representation }, { references })` registers an exported `type` alias plus a runtime schema `const` for each root, together with the definitions they reference, and returns a `ReadonlyMap` from each requested name to its declaration binding. The map keys stay the requested names even if a declaration had to be renamed. `declare(name)` reserves your own binding, `define(binding, fragments, dependencies)` supplies its source, and `print()` renders imports, then declarations, then anything appended with `add`. Pass `{ typeOnly: true }` to emit types only.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Codegen, Schema } from "effect"

const CompBand = Schema.Struct({ level: Schema.Int, salaryMid: Schema.Int })
const { representation, references } = Schema.toRepresentation(CompBand)

const module = new Codegen.Module()
const generated = module.addSchemas({ CompBand: representation }, { references })

// Add a declaration next to the generated schema; bindings resolve to final names.
const compBand = generated.get("CompBand")
const SchemaNs = Codegen.importNamespace("effect/Schema", "Schema")
const codec = module.declare("CompBandJson")
if (compBand !== undefined) {
  module.define(codec, [Codegen.code`export const ${codec} = ${SchemaNs}.toCodecJson(${compBand})`], [compBand])
}

const source = module.print()
// import * as Schema from "effect/Schema"
//
// export type CompBand = { readonly "level": number, readonly "salaryMid": number }
//
// export const CompBand = Schema.Struct({ "level": Schema.Int, "salaryMid": Schema.Int })
//
// export const CompBandJson = Schema.toCodecJson(CompBand)
```

Built-in schemas and checks are written from the representation ID and arguments recorded when the schema was created, including after a JSON round trip, so a mutable argument such as a `Date` bound prints with its original value even if the object was changed later. A custom declaration or filter needs a `toCode` annotation (`SchemaRepresentation.Generation.Declaration` / `Check`), which also takes precedence over a built-in; a missing one throws `Missing toCode callback` with its document path, and so does replacing a built-in's representation ID without supplying one. A callback must interpolate the code strings it receives unchanged and return a supported expression (imports, qualified names, generic and structural types, API calls, literal/object/array arguments, zero-argument arrows); move anything else, such as a function with local declarations, into an imported helper. Recursive representations need explicit suspensions. When your own declaration uses a returned binding eagerly, list it in `define`'s dependencies; a missing definition or an eager cycle throws when printing. Bindings throw if coerced to a string, so always embed them through `code`.

**Reach for it when** you generate schema source — from a stored representation, an imported JSON Schema, or an OpenAPI document — or any TypeScript module whose names and imports must be managed rather than concatenated.

## SchemaIssue

`effect/SchemaIssue` — stable

The structured error tree produced when parsing fails. Leaf nodes: `InvalidType`, `InvalidValue`, `MissingKey`, `UnexpectedKey`, `Forbidden`, `OneOf`. Composite nodes: `Composite`, `Filter`, `Pointer`, `Encoding`, `AnyOf`. `SchemaError` (thrown/failed by runners) carries this tree in its `.issue` field.

**Mental model.** Parsing produces a tree of failures mirroring the data's shape. An issue does not format itself through `String(issue)`; formatting is explicit. `SchemaIssue.makeFormatterDefault()` returns a readable string, while `makeFormatterStandardSchemaV1()` returns `{ issues: [{ path, message }, ...] }`. Rejected inputs are omitted by default and are only attached when parsing with `{ reportInput: true }`; use `SchemaIssue.hasInput` before reading one.

```ts
import { Effect, Result, Schema, SchemaIssue } from "effect"

// A raw HRIS record we expect to decode into an Employee.
const Employee = Schema.Struct({
  name: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
})

const program = Schema.decodeUnknownEffect(Employee)({}, { errors: "all" }).pipe(
  Effect.catchTag("SchemaError", (error) => {
    // error.issue is the structured tree; format it to { path, message }[].
    const issues = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues
    console.error(issues)
    // [ { path: ["name"],  message: "Missing key" },
    //   { path: ["level"], message: "Missing key" } ]
    return Effect.void
  })
)

// Human-readable formatting is explicit; String(issue) is not the formatter.
const result = Schema.decodeUnknownResult(Employee)({ name: 1, level: "senior" })
if (Result.isFailure(result)) {
  console.log(SchemaIssue.makeFormatterDefault()(result.failure.issue))
}
```

**A path/message list isn't redaction.** With `reportInput: true`, a wrong-type value can appear in both the `SchemaError.message` and the Standard Schema issue's `message`. Keep it off for sensitive inputs, and avoid embedding values in custom messages.

**Customize wording with formatter hooks.** `makeFormatterStandardSchemaV1` accepts a `leafHook` (terminal issues: `MissingKey`, `InvalidType`, `UnexpectedKey`, ...) and a `checkHook` (failed filters; return `undefined` to keep the `Expected ...` fallback). A hook handles the tags it cares about and delegates the rest to `SchemaIssue.defaultLeafHook` / `SchemaIssue.defaultCheckHook`, which honor `message` annotations first. This keeps wording — or translation keys — a presentation concern at the boundary instead of scattering strings through schemas, and `Schema.toStandardSchemaV1` accepts the same two hooks. The schema-side alternative is in [Custom error messages](schema-in-depth#8-custom-error-messages).

```ts
import { Result, Schema, SchemaIssue } from "effect"

const RaiseRequest = Schema.Struct({ employeeId: Schema.String, percent: Schema.Finite })

const toFieldErrors = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) =>
    issue._tag === "MissingKey" ? "errors.required" : SchemaIssue.defaultLeafHook(issue)
})

const result = Schema.decodeUnknownResult(RaiseRequest)({}, { errors: "all" })
if (Result.isFailure(result)) {
  console.log(toFieldErrors(result.failure.issue).issues)
  // [ { path: ["employeeId"], message: "errors.required" },
  //   { path: ["percent"],    message: "errors.required" } ]
}
```

Official guide: [Error Formatters](https://effect.website/docs/v4/schema/error-formatters).

**Reach for it when** you need to act on a validation failure: render field-level errors, build custom messages for rejected rows, localize messages, or pattern-match issue tags to react differently to distinct failure kinds.

## Schema.SchemaError

`effect/Schema` — stable

The public error wrapper used by the high-level `Schema.decode*` and `Schema.encode*` adapters. `Schema.SchemaError` is tagged `"SchemaError"` and carries the raw `SchemaIssue.Issue` in `.issue`; its `.message` applies the default formatter. `Schema.isSchemaError` safely recognizes it, including across duplicated package copies. It lives in the `Schema` namespace; there is no standalone `effect/SchemaError` module.

JSON serialization and Node inspection expose only `{ _tag: "SchemaError", message }`, not the issue's schema AST. Access `.issue` explicitly for programmatic diagnostics; do not depend on `JSON.stringify(error)` to preserve the issue tree. The formatted message can still contain input data, so compact serialization is not secret redaction.

```ts
import { Result, Schema, SchemaIssue, SchemaParser } from "effect"

const Employee = Schema.Struct({ id: Schema.String, level: Schema.Int })

// High-level Schema adapters wrap the issue.
const decoded = Schema.decodeUnknownResult(Employee)({ id: 1 })
if (Result.isFailure(decoded) && Schema.isSchemaError(decoded.failure)) {
  console.log(decoded.failure.message)
  console.log(SchemaIssue.makeFormatterDefault()(decoded.failure.issue))
}

// Low-level SchemaParser adapters expose SchemaIssue.Issue directly.
const raw = SchemaParser.decodeUnknownResult(Employee)({ id: 1 })
if (Result.isFailure(raw)) {
  console.log(raw.failure._tag)
}
```

`Employee.makeEffect(input)` (or `SchemaParser.makeEffect(Employee)(input)`) fails with a raw `SchemaIssue.Issue`, not the wrapper. For validation failures, high-level sync/Promise decoders throw or reject `SchemaError`; parser sync/Promise adapters throw or reject a plain `Error` whose `cause` is the raw issue.

> **Existing classes:** Use `Schema.instanceOf(Constructor)` when the boundary already contains instances. It checks identity only (and needs a public constructor; fall back to `Schema.declare` with an `instanceof` guard otherwise) — to validate the instance's fields too, add a `Schema.makeFilter` that runs a struct decoder such as `Schema.decodeUnknownResult(Fields)` over the instance and returns the failure's `.issue`. For a struct-on-the-wire codec, explicitly combine the struct, `Schema.decodeTo`, and a `SchemaTransformation.transform` that constructs and projects the class; or define the model with `Schema.Class` when you own it.

**Reach for it when** you need to detect, transport, or explicitly format high-level schema failures. Reach for raw `SchemaIssue.Issue` via `SchemaParser` when implementing codecs or issue-tree tooling.

## JsonSchema

`effect/JsonSchema` — stable

`Schema.toJsonSchemaDocument` derives a Draft 2020-12 document. `JsonSchema` handles `$ref` resolution, OpenAPI component keys and conversion between dialects (Draft-07, Draft 2020-12, OpenAPI 3.0/3.1). Annotations (`description`, `title`, custom keys via `includeAnnotationKey`) flow into output. Not every runtime shape is representable: a struct with a symbol property name throws during generation.

```ts
import { Schema } from "effect"

// The request body for "set a salary band" on the compensation API.
const CompBand = Schema.Struct({
  level: Schema.Int.annotate({ description: "Job level, e.g. 5 for IC5" }),
  salaryMid: Schema.Int
})

const doc = Schema.toJsonSchemaDocument(CompBand)
console.log(JSON.stringify(doc.schema, null, 2))
// {
//   "type": "object",
//   "properties": {
//     "level": {
//       "type": "integer",
//       "minimum": -9007199254740991,
//       "maximum": 9007199254740991,
//       "description": "Job level, e.g. 5 for IC5"
//     },
//     "salaryMid": { "type": "integer", "minimum": -9007199254740991, "maximum": 9007199254740991 }
//   },
//   "required": ["level", "salaryMid"],
//   "additionalProperties": true
// }

// Publish a closed contract instead: unknown properties are rejected by validators.
const closed = Schema.toJsonSchemaDocument(CompBand, { onExcessProperty: "error" })
// closed.schema.additionalProperties === false
```

Two things to know about documents you generate yourself with `Schema.toJsonSchemaDocument`. (OpenAPI documents derived by `HttpApi` are a separate path: `OpenApi.fromApi` emits **closed** objects, `"additionalProperties": false` — see [HTTP API](../interfaces/http-api).)

- **Objects are open by default.** Generation now mirrors Effect decoding, which ignores excess properties unless told otherwise, so a `Struct` emits `"additionalProperties": true`. The old `{ additionalProperties }` generation option is gone: use `{ onExcessProperty: "ignore" }` (the default) or `{ onExcessProperty: "error" }` for a closed object, and model a schema-valued "rest" with `Schema.Record` or `Schema.StructWithRest` rather than an option. If a consumer relied on the previous closed default — a strict validator, a generated client, a structured-output provider — opt back in explicitly.
- **Check constraints and annotations are compacted** into the node when possible (`"type": "integer", "description": …`) instead of being wrapped in `allOf`. Colliding numeric, length, item-count, and property-count bounds are tightened in place; redundant inclusive/exclusive bounds on the same side are removed. Other incompatible keyword collisions can still require `allOf`. `Schema.Int` / `isInt` emit exact JSON Schema integers with safe-integer bounds; composing a stricter bound keeps the tighter constraint, and exact integer union branches preserve `oneOf`. Snapshot tests of generated documents need refreshing.

On the import side (`SchemaRepresentation.fromJsonSchemaDocument`), unsupported references, validation keywords, and object-valued `const`/`enum` are now **rejected with a path-qualified explanation** instead of being silently weakened. `$ref` pointers may target locations below a top-level definition (`#/$defs/Note/properties/title`), including shared and recursive schemas; circular pointer aliases are rejected. `includeAnnotationKey` on `fromJsonSchemaDocument` / `fromJsonSchemaMultiDocument` keeps selected custom keywords (such as `x-*` extensions) as schema annotations. A `contentSchema` keyword that contains a `$ref` is not kept as an annotation, so generated schema code never carries a dangling reference. Intersections (`allOf`) of overlapping unions are supported when the alternatives are separated by root type or by a required literal property (including through references); incompatible alternatives are pruned first, and other intersections that would duplicate nested choices are still rejected.

**Imported objects stay open.** A JSON Schema object without `additionalProperties` imports as an open struct, so the imported decoder keeps excess keys the original Effect decoder would strip. The experimental `{ closeObjects: true }` import option closes objects that declare properties when no contributing object sets `additionalProperties`; it runs after `allOf` composition, so inherited fields stay valid, and it leaves explicit `additionalProperties` constraints and free-form objects alone. A closed object then strips excess keys by default, or rejects them under `onExcessProperty: "error"`.

**What the document describes.** Four rules explain most surprising output:

- **It describes the canonical JSON input.** `Schema.Option(...)` is a union of tagged objects. `Schema.Number`'s JSON codec accepts `"Infinity"`, `"-Infinity"` and `"NaN"` as well as numbers; the plain decoder does not. `FiniteFromString` emits `{ "type": "string" }`, so `"oops"` can pass a JSON Schema validator but still fail the codec. Use `Schema.annotateEncoded({ description })` to document the wire side. `Schema.fromJsonString(inner)` describes a string with `contentMediaType: "application/json"` and `contentSchema` for the contents.
- **Inspect `definitions` before publishing.** The default reference policy hoists named nodes. An inherited identifier on a transformation can acquire an `Encoded` suffix (`Amount` → `AmountEncoded`); a slash becomes `~1` in the `$ref` path, not in the definition key. Use `annotateEncoded` for an explicit wire name. A recursive node always needs a reference; unnamed ones get generated names. `referencePolicy` can customize allocation.
- **Checks become keywords only when they know how.** Built-in checks map to `minLength`, `pattern`, numeric bounds, `uniqueItems`, and so on. A custom `Schema.makeFilter` contributes nothing unless it carries a `toJsonSchema` annotation ([section 5 of Schema](schema#5-refinements-check-and-refine)); `{ generateDescriptions: true }` turns each check's `expected` text into a `description`.
- **`optionalKey` and `optional` differ on the wire.** `optionalKey` only removes the property from `required`; `optional` also widens the property to allow `null`, because JSON cannot carry `undefined`.

```ts
import { JsonSchema, Schema } from "effect"

interface OrgNode {
  readonly name: string
  readonly reports: ReadonlyArray<OrgNode>
}

const OrgNode: Schema.Codec<OrgNode> = Schema.Struct({
  name: Schema.String,
  reports: Schema.Array(Schema.suspend((): Schema.Codec<OrgNode> => OrgNode))
}).annotate({ identifier: "OrgNode" }) // a stable $defs name for the cycle

const orgDoc = Schema.toJsonSchemaDocument(OrgNode)
// orgDoc.schema      -> { "$ref": "#/$defs/OrgNode" }
// orgDoc.definitions -> { OrgNode: { "type": "object", ... "items": { "$ref": "#/$defs/OrgNode" } } }

// Sending orgDoc.schema alone would leave its reference unresolved.
const standalone = { ...orgDoc.schema, $defs: orgDoc.definitions }

// Generation always targets Draft 2020-12; other dialects are pure conversions.
const draft07 = JsonSchema.toDocumentDraft07(orgDoc) // also toDocumentDraft04, toMultiDocumentOpenApi3_1
```

**Reading OpenAPI schemas.** `JsonSchema.fromSchemaOpenApi3_1(schema)` and `fromSchemaOpenApi3_0(schema)` convert one OpenAPI schema object into a Draft 2020-12 document. Their unstable `onReference` option reports the original string of every `$ref` the converter visits (and every `$dynamicRef` under 3.1), with `{ keyword }`, synchronously and before rewriting. Use it to collect the components to look up, without a second walk. Resolving and deduplicating them stays with the caller.

```ts
import { JsonSchema } from "effect"

const referenced = new Set<string>()
JsonSchema.fromSchemaOpenApi3_1(
  { properties: { manager: { $ref: "#/components/schemas/Employee" } } },
  { onReference: (reference) => referenced.add(reference) }
)
// referenced: Set { "#/components/schemas/Employee" }
```

**Which model owns which artifact.** A value schema knows a shape. It does not know methods, paths, parameter locations, status codes, per-endpoint errors, security, or media types; those facts live on the assembled `HttpApi`. So **derive JSON Schema from `Schema` for value contracts, and derive the OpenAPI document from the API** with [`OpenApi.fromApi`](../interfaces/http-api#openapi). Point a generator at the wrong model and its output silently lacks everything that only the other model records.

Official guide: [Schema to JSON Schema](https://effect.website/docs/v4/schema/json-schema) (it documents an `additionalProperties` generation option and closed-by-default output; use `onExcessProperty`, with open output by default).

**Reach for it when** you need a machine-readable *value* contract for external consumers: JSON Schema config validation, cross-language codegen of a payload, or structured-output LLM prompting. For an HTTP API description, generate OpenAPI from `HttpApi` instead.

## StandardSchema

`effect/StandardSchema` — stable

The **type definitions** of the [Standard Schema](https://standardschema.dev) V1 specification — `StandardSchemaV1`, `StandardTypedV1`, and the experimental `StandardJSONSchemaV1` — vendored verbatim so `effect` no longer depends on `@standard-schema/spec`. The module is types only; the conversion lives on `Schema`.

`Schema.toStandardSchemaV1(schema, { leafHook?, checkHook?, parseOptions? })` returns a value that is *both* the original schema and a Standard Schema, so libraries that accept Standard Schema (form libraries, routers, tRPC-style tooling) can validate with an Effect schema. Validation runs the schema's decoder: the result is `{ value }` or `{ issues }`, where each issue carries a `path` and a message produced by the hooks. It is synchronous unless the schema needs an asynchronous step, in which case `validate` returns a `Promise` — consumers must handle both.

```ts
import { Schema } from "effect"
import type { StandardSchema } from "effect"

const RaiseRequest = Schema.Struct({
  employeeId: Schema.NonEmptyString,
  raisePercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 0.15 }))
})

// One value: still an Effect Schema, and also a Standard Schema V1.
const standard = Schema.toStandardSchemaV1(RaiseRequest)

// A library-facing signature can name the vendored type directly.
const validateWith = <I, O>(schema: StandardSchema.StandardSchemaV1<I, O>, input: unknown) =>
  schema["~standard"].validate(input)

const result = validateWith(standard, { employeeId: "", raisePercent: 0.4 })
if (!(result instanceof Promise) && result.issues) {
  result.issues.map((issue) => issue.path) // [["employeeId"], ["raisePercent"]]
}
```

Only decoding is exposed — Standard Schema has no encode direction — and a schema that requires decoding services cannot be converted. `Schema.toStandardJSONSchemaV1` targets a still-experimental extension of the spec; treat it as unstable. Its `draft-07` and `draft-2020-12` outputs carry the root `$schema`. Both converters return fresh copies, so hooks and parse options from one call never leak into another.

Integration facts: the vendor string is `"effect"`; the adapter collects **all** issues by default (pass `{ parseOptions: { errors: "first" } }` to change that); `leafHook` / `checkHook` are the same hooks [`SchemaIssue`](#schemaissue) formatters take; and a **defect** raised while decoding is not thrown but reported as one issue without a `path`, whose message is the rendered cause — stack trace included — so never show a path-less issue to an end user verbatim.

Official guide: [Schema to Standard Schema](https://effect.website/docs/v4/schema/standard-schema).

**Reach for it when** a third-party library asks for a Standard Schema and you want your Effect schema to remain the single source of truth.

## JsonPatch

`effect/JsonPatch` — stable

Compute and apply deterministic diffs over JSON values. A `JsonPatch` is an ordered list of `add`/`remove`/`replace` operations addressed by JSON Pointer paths (deterministic subset of RFC 6902). `get(oldValue, newValue)` produces the patch; `apply(patch, value)` replays it without mutating the input. `apply` throws on a malformed JSON Pointer escape (`/a~2`, or a trailing `~`) rather than treating it as a literal key. For line- or character-level diffs of text, see [TextDiff](functional-toolkit#textdiff).

```ts
import { JsonPatch } from "effect"

// A merit-cycle review: the plan before and after a manager's edits.
const before = { recommendations: [{ employeeId: 1, newSalary: 185000 }], approved: false }
const after  = {
  recommendations: [{ employeeId: 1, newSalary: 192400 }, { employeeId: 2, newSalary: 150000 }],
  approved: true
}

const patch = JsonPatch.get(before, after)
// [ { op: "replace", path: "/approved",                    value: true },
//   { op: "replace", path: "/recommendations/0/newSalary", value: 192400 },
//   { op: "add",     path: "/recommendations/1",           value: { employeeId: 2, newSalary: 150000 } } ]

JsonPatch.apply(patch, before) // deep-equals `after`
```

> **Tip:** For schema-typed values, `Schema.toDifferJsonPatch(schema)` gives you a `Differ` that diffs decoded values straight into a `JsonPatch` — handy for optimistic edits and audit logs where you want diffs of domain types, not raw JSON.

**Reach for it when** syncing state across a wire or recording how structured data changed. The diff is deterministic, not guaranteed to be the shortest possible patch.

## JsonPointer

`effect/JsonPointer` — stable

The RFC 6901 conversions underlying `JsonPatch` paths and JSON Schema `$ref`s. `escapeToken` encodes `~`→`~0` and `/`→`~1`; `unescapeToken` reverses it. `formatUriFragment(path)` and `parseUriFragment(fragment)` convert a whole token path to and from the `#/...` URI-fragment form, adding percent-encoding; parsing returns `undefined` for a malformed fragment.

```ts
import { JsonPointer } from "effect"

// A comp-band key like "eng/backend" needs escaping to live in a pointer path.
JsonPointer.escapeToken("eng/backend~ic5")   // "eng~1backend~0ic5"
JsonPointer.unescapeToken("eng~1backend~0ic5") // "eng/backend~ic5"

// Whole-pointer URI fragments, as used by "$ref".
JsonPointer.formatUriFragment(["$defs", "eng/backend"]) // "#/$defs/eng~1backend"
JsonPointer.parseUriFragment("#/$defs/eng~1backend")    // ["$defs", "eng/backend"]
JsonPointer.parseUriFragment("#/%")                     // undefined: not a valid fragment
```

**Reach for it when** building or parsing JSON Pointer paths by hand, particularly for keys containing slashes or tildes.

## Model

`effect/schema/Model` — unstable

Define a domain model once and derive operation-specific variants: `select`, `insert`, `update` (database-facing) and `json`, `jsonCreate`, `jsonUpdate` (API-facing). Field declaration helpers encode per-variant behavior: `Model.GeneratedByDb` (omit on insert, present on select), `Model.DateTimeInsertFromDate` (set on insert), `Model.DateTimeUpdateFromDate` (set on update), `Model.Sensitive` (hidden from JSON), `Model.FieldOption` (nullable column ↔ `Option`).

```ts
import { Schema } from "effect"
import { Model } from "effect/schema"

export const EmployeeId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("EmployeeId"))

// Every Model helper below is part of the unstable `effect/schema/Model` module.
export class Employee extends Model.Class<Employee>("Employee")({
  id: Model.GeneratedByDb(EmployeeId),       // omitted on insert, present on select
  name: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  baseSalary: Model.Sensitive(Schema.BigDecimal), // hidden from the JSON API
  createdAt: Model.DateTimeInsertFromDate,   // set when inserting
  updatedAt: Model.DateTimeUpdateFromDate    // defaults on insert and update
}) {}

Employee         // select schema (the default variant)
Employee.insert  // insert schema — no `id`; both timestamps have constructor defaults
Employee.update  // requires name, level and baseSalary; no id; updatedAt defaults on make
Employee.json    // outward JSON API shape — no baseSalary
Employee.jsonCreate
Employee.jsonUpdate

// Any variant can be promoted to a real class with derived getters.
class EmployeeJson extends Schema.Class<EmployeeJson>("EmployeeJson")(Employee.json) {
  get displayName() { return `${this.name} (L${this.level})` }
}
```

`GeneratedByDb` includes `id` only in `select` and `json`. The timestamps are **constructor** defaults, not database triggers or decoding defaults. `update` is a write schema, not a partial PATCH body. `Sensitive` excludes a field from the three JSON variants; it does not redact the selected instance. Encode with `Employee.json`, not the default variant, for the public response.

**Reach for it when** persisted shape, write shape, and public API shape diverge — almost any real domain entity. Natural companion to the SQL modules: `Employee.insert` is exactly the schema an insert query wants.

## VariantSchema

`effect/schema/VariantSchema` — unstable

The general "one definition, many variants" mechanism that `Model` is built on. `VariantSchema.make({ variants, defaultVariant })` produces a toolkit — `Struct`, `Class`, `Union`, `Field`, `FieldOnly`, `FieldExcept`, `fieldEvolve`, `extract` — specialized to your variant names. `Model` is `VariantSchema.make({ variants: ["select","insert","update","json","jsonCreate","jsonUpdate"], defaultVariant: "select" })`.

**Mental model.** Fix a set of views over the same data, then declare each field's behavior per view: shared by all variants (plain schema), restricted to some (`FieldOnly(["read"])`), excluded from some (`FieldExcept(["public"])`), or given a different schema per variant (`Field({ read: ..., write: ... })`). The toolkit derives a real `Schema` for every variant.

```ts
import { Schema } from "effect"
import { VariantSchema } from "effect/schema"

// Define your own variant axis — what an employee sees vs. what an HRBP sees.
const { Class, Field, FieldExcept } = VariantSchema.make({
  variants: ["employee", "hrbp"],
  defaultVariant: "employee"
})

class CompProfile extends Class<CompProfile>("CompProfile")({
  employeeId: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSalary: Schema.BigDecimal,
  // Only HRBPs see the performance rating.
  rating: FieldExcept(["employee"])(Schema.String),
  // Employees get a public label; HRBPs get a numeric band.
  band: Field({ employee: Schema.String, hrbp: Schema.Int })
}) {}

CompProfile      // the "employee" variant (default)
CompProfile.hrbp // the "hrbp" variant, including rating
```

**Reach for it when** you need `Model`'s "derive many shapes from one" power with a different set of variants than the built-in DB/JSON ones.

## Testing schemas with TestSchema

`effect/testing/TestSchema` — unstable

Assertion helpers for testing schemas. `new TestSchema.Asserts(schema)` groups checks: decoding succeeds/fails as expected, encoding round-trips, `make` behaves, and the derived arbitrary generates valid values. `Decoding` and `Encoding` are also exported standalone.

**Mental model.** Test decoding, encoding and construction separately. `arbitrary().verifyGeneration()` checks generated `Type` values against `Schema.is`; it does not run your wire transformation. `verifyRoundTrip` encodes and decodes a generated value, then compares it with the original using `Schema.toEquivalence`. An equality override that compares only IDs can miss corruption of every other field.

```ts
import { Schema } from "effect"
import { TestSchema } from "effect/testing"

// An equity grant whose vesting math we want to trust for any generated value.
const EquityGrant = Schema.Struct({
  shares: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
  vestingMonths: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 48 }))
})

// TestSchema is unstable end to end — every member used below is too.
const asserts = new TestSchema.Asserts(EquityGrant)

// Decoding: check a valid record and the diagnostic for an omitted key.
await asserts.decoding().succeed({ shares: 4000, vestingMonths: 48 })
await asserts.decoding().fail({ shares: 4000 }, 'Missing key\n  at ["vestingMonths"]')

// Transformations: assert the decoded value differs from the input.
await new TestSchema.Asserts(Schema.FiniteFromString).decoding().succeed("4000", 4000)
await new TestSchema.Asserts(Schema.FiniteFromString).encoding().succeed(4000, "4000")

// Sample the derived arbitrary and assert that generated grants satisfy the schema.
// This is a useful property-based check, not a mathematical proof.
asserts.arbitrary().verifyGeneration()
```

**A requirement is done when both its accepted and its rejected case have a test.** Pair every schema rule with the test that proves it:

| Schema requirement | Proof |
| --- | --- |
| Required field | the same input without the key fails |
| Finite set of literals or tags | an unknown literal fails |
| Optional key | omitted input decodes, *and* a bad present value fails |
| Check (range, pattern, cross-field) | an invalid value fails; valid values pass through unchanged |
| Decoding default | omitted decodes to the default; an explicit falsy value is kept; an explicit invalid value fails |
| Transformation | decode output and encode output are each asserted, not only the round trip |
| Unknown ingress | the failure is a `SchemaError` in the error channel, not a defect |

**The minimum set per boundary is four cases**: one valid wire object (decoded, then encoded back), one missing required field, one bad value, and one excess property under the policy that boundary chose ([section 5 of Schema in Depth](schema-in-depth#5-parse-options-are-boundary-policy)).

`Arbitrary.schema` can omit an optional decoded key, but it won't test how an omitted **wire** key becomes a required defaulted field. Keep explicit encoded fixtures for those defaults, malformed inputs and legacy forms. To generate values satisfying additional business rules, use a schema check, a purpose-built generator or `Arbitrary.filter` (which spends the discard budget). See the [Schema deep dive](../deep-dives/schema-from-external-input-to-domain-and-back#test-the-contract-in-both-directions) for round-trip laws.

Official guide: [Schema to Arbitrary](https://effect.website/docs/v4/schema/arbitrary).

**Reach for it when** writing tests for schemas — especially custom transformations and refinements. `verifyGeneration(options?)` runs a native `Arbitrary.checkEffect` property (20 runs by default) that generated values satisfy `Schema.is`; `verifyRoundTrip(options?)` (with an Effect-returning `verifyRoundTripEffect` twin) checks decode∘encode round trips. Both take `Arbitrary.CheckOptions` (`{ seed, runs, maxDiscards, maxShrinks, replay }`) directly, bound unsuccessful generation, and report the shrunk input and replay token on failure. An `Exhausted` result (and an `Arbitrary.SampleError` from sampling) carries a `diagnostics` array naming each pattern check that could not guide generation and its schema path, which is usually why the discard budget ran out. Failing string inputs shrink by deleting characters anywhere in the string, so a replay token recorded against an older build may need recording again. `decoding().fail(input, message)` pins down error messages; `decoding().failEffect` / `encoding().succeedEffect` / `encoding().failEffect` are the lazy-`Effect` twins of `fail` / `succeed`.
