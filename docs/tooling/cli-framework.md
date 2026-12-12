# CLI Framework

The CLI modules define parsers, help, completions, prompts, and command handlers as typed values that compose with ordinary Effects and Layers. Import the barrel with `import { Argument, Command, Flag, Prompt } from "effect/cli"`, or use the module paths shown in each section.

> **Warning:** The framework lives under `effect/cli`; pin the Effect version because this surface can change between minor releases. The release-matched [`ai-docs` CLI example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/70_cli) provides a compact runnable companion.

## CliConfig

`effect/cli/CliConfig` — unstable

A fiber-scoped `Context.Reference` controlling runner-wide CLI behavior. Its service contains the ordered list of built-in global flags installed by `Command.run`; the default is `GlobalFlag.BuiltIns`. Earlier action flags have precedence.

```ts
import { Effect } from "effect"
import { CliConfig, Command, GlobalFlag } from "effect/cli"

const app = Command.make("comp", {}, () => Effect.void)

// Keep help, version, and completions, but do not accept --log-level.
const withoutLogLevel = CliConfig.layer({
  builtIns: GlobalFlag.BuiltIns.filter((flag) => flag !== GlobalFlag.LogLevel)
})

const program = Command.run(app, { version: "1.0.0" }).pipe(
  Effect.provide(withoutLogLevel)
)
```

`CliConfig.make(options)` returns a value merged over the defaults; `CliConfig.layer(options)` provides it for parsing, help generation, and command execution. This only controls built-ins — application-specific global flags still attach with `Command.withGlobalFlags`.

**Reach for it when** embedding a CLI, constraining its global surface, or removing a built-in flag that conflicts with your application.

## Command

`effect/cli/Command` — unstable

`Command.make(name, config, handler)` describes how to parse input and run a handler. In `Command<Name, Input, ContextInput, E, R>`, distinguish **running** the command from **reading** it:

- `Command.run` and `Command.runWith` parse the selected command's `Input` and run its handler, an Effect returning `void` with error `E` and requirements `R`. Selecting a child skips the parent's ordinary flags, positional arguments, and handler.
- `yield* parentCommand` in a child handler reads the parent's `ContextInput` — **only its shared flags**. It does not run the parent. Declare `withSharedFlags` before wiring the children; these flags can appear on either side of the subcommand name.

> **Note:** `effect/ui` also exports a module named `Command` — UI side effects issued by components, unrelated to this one. Import the CLI module from `effect/cli` (or `effect/cli/Command`), and alias one of them (`import { Command as CliCommand } from "effect/cli"`) in a file that needs both. See [UI](../systems/ui).

```ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect } from "effect"
import { Command, Flag } from "effect/cli"

// Reusable flag — share it across commands
const outputFormat = Flag.Literals("format", ["table", "json", "csv"]).pipe(
  Flag.withAlias("f"),
  Flag.withDescription("Output format for results"),
  Flag.withDefault("table" as const)
)

// Root command: declares shared flags visible to all subcommands
const comp = Command.make("comp").pipe(
  Command.withSharedFlags({
    format: outputFormat,
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withAlias("V"), // keep -v for the built-in --version
      Flag.withDescription("Print diagnostic output"),
      Flag.withDefault(false) // an omitted boolean flag is otherwise a MissingOption error
    )
  }),
  Command.withDescription("Compensation administration CLI")
)

// Subcommand: grant equity to an employee
const grant = Command.make(
  "grant",
  {
    employee: Flag.String("employee").pipe(
      Flag.withAlias("e"),
      Flag.withDescription("Employee ID (e.g. e-42)")
    ),
    shares: Flag.Int("shares").pipe(
      Flag.withDescription("Number of RSU shares to grant")
    ),
    cliff: Flag.String("cliff").pipe(
      Flag.withDescription("Cliff period, e.g. 12mo"),
      Flag.withDefault("12mo")
    )
  },
  Effect.fn(function*({ employee, shares, cliff }) {
    // Access parent's shared flags by yielding the parent command
    const root = yield* comp
    if (root.verbose) {
      yield* Console.log(`format=${root.format} action=grant`)
    }
    yield* Console.log(
      `Granted ${shares} RSUs to ${employee} with ${cliff} cliff`
    )
  })
).pipe(
  Command.withDescription("Grant equity (RSUs) to an employee"),
  Command.withExamples([
    {
      command: "comp grant --employee e-42 --shares 1000 --cliff 12mo",
      description: "Grant 1 000 RSUs to employee e-42 with a 12-month cliff"
    }
  ])
)

// Subcommand: start a merit review cycle
const reviewStart = Command.make(
  "start",
  {
    cycle: Flag.String("cycle").pipe(
      Flag.withDescription("Merit cycle ID, e.g. 2025-Q1"),
      Flag.withDefault("current")
    ),
    budget: Flag.Int("budget").pipe(
      Flag.withDescription("Approved merit budget in USD")
    )
  },
  Effect.fn(function*({ cycle, budget }) {
    const root = yield* comp
    if (root.verbose) {
      yield* Console.log(`format=${root.format} action=review/start`)
    }
    yield* Console.log(`Merit review cycle "${cycle}" started — budget $${budget}`)
  })
).pipe(
  Command.withDescription("Start a new merit review cycle"),
  Command.withAlias("s")   // comp review s --budget 500000
)

// Group review actions under a "review" parent subcommand
const review = Command.make("review").pipe(
  Command.withDescription("Manage merit review cycles"),
  Command.withSubcommands([reviewStart])
)

// Wire subcommands and run
comp.pipe(
  Command.withSubcommands([grant, review]),
  Command.run({ version: "1.0.0" }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)
```

> **Tip:** Use `Command.withSharedFlags` for typed values that child handlers read by yielding their parent command. Use `Command.withGlobalFlags` for runner-wide actions or settings rather than ordinary parsed command input.

### Key combinators

| Combinator | Purpose |
| --- | --- |
| `Command.make(name, config, handler)` | Constructor — name + typed config + optional inline handler |
| `Command.withHandler(fn)` | Attach or replace the handler after construction; the command keeps its existing error type, so validation errors and a replaced handler's errors stay in `E` |
| `Command.withSubcommands([...])` | Register children individually or in `{ group, commands }` groups for help; their errors and remaining requirements flow up |
| `Command.withSharedFlags({...})` | Parent flags visible inside all subcommand handlers |
| `Command.withGlobalFlags([...])` | Attach actions or settings to this command and its descendants |
| `Command.withDescription(s)` | Long description shown in `--help` |
| `Command.withShortDescription(s)` | One-liner shown in parent's subcommand list |
| `Command.withAlias(s)` | Alternate invocation name (`review start` → `review s`) |
| `Command.unlisted` | Keep a command invocable but omit it from normal listings/help |
| `Command.annotate(key, value)` / `Command.annotateMerge(context)` | Attach metadata for `HelpDoc` and `CommandSpec` |
| `Command.withExamples([...])` | Curated examples shown at the bottom of `--help`; pass `({ commandPath }) => [...]` to derive them from where the command is mounted |
| `Command.validate(f)` | Check the parsed input before the handler runs (for example mutually exclusive flags). A `CliError` such as `CliError.ValidationError` is shown with help like a parse error; any other error is reported like a handler failure and added to the command's error type (see [below](#validating-input-across-flags)) |
| `Command.provide(layer)` | Provide a Layer to the handler (static or derived from parsed input) |
| `Command.provideSync(key, value)` / `Command.provideEffect(key, effect)` | Supply a service to the handler; the second argument can also be a function of parsed input |
| `Command.provideEffectDiscard(effect)` | Run setup before the handler, discarding its result; accepts a function of parsed input too |
| `Command.wizard(cmd, { prefix? })` | Prompt for an argument vector without executing it. The default prefix includes the command name; omit it when passing the result to `runWith` |
| `Command.run({ version })` | Convert to a runnable `Effect` (reads argv from `Stdio`) |
| `Command.runWith(cmd, cfg)(args)` | Run with an explicit `string[]` — great for testing |

**Order matters.** `Command.provide` and its variants wrap the handler, not parsing or validation. Put them **after** `withSubcommands` to wrap child dispatch too. Likewise, set the parent's own `withHandler` **before** `withSubcommands`: a later `withHandler` replaces the dispatcher.

> **Testing:** `Command.runWith(rootCmd, { version: "1.0.0" })(["grant", "--employee", "e-42", "--shares", "1000"])` runs against explicit `argv`. Its requirements always include `Command.Environment`, so provide `NodeServices.layer` or the in-memory environment shown below.

### Validating input across flags

`Command.validate(f)` checks parsed input, including defaults and fallback answers. Validations run in order, stop at the first failure, and survive a later `withHandler`. Add a validation after `withSharedFlags` to see the shared flags. A parent validation added **before** `withSubcommands` runs only for the parent itself; one added **after** also runs on child invocations, after the child parses, with the parent's shared input rather than the child's local options. Validation can use `Command.Environment`, not services supplied only to the handler. The error decides how the failure is reported:

| Validation fails with | Reported as |
| --- | --- |
| a `CliError`, usually `CliError.ValidationError({ message })` | a usage mistake: `Command.run` prints the help and the message, then fails with `ShowHelp` |
| any other error | a handler failure: no help, the original error reaches the caller, its `CliError.userMessage` (if any) is rendered unless `renderErrors` is `false`, and its type is added to the command's `E` |

```ts
import { Effect, Option, Schema } from "effect"
import { CliError, Command, Flag } from "effect/cli"

class ConflictingSources extends Schema.TaggedError<ConflictingSources>()("ConflictingSources", {}) {
  override get [CliError.userMessage]() {
    return "--plan-file and --plan-url cannot be used together"
  }
}

export const importPlan = Command.make(
  "import",
  {
    planFile: Flag.String("plan-file").pipe(Flag.optional),
    planUrl: Flag.String("plan-url").pipe(Flag.optional)
  },
  ({ planFile, planUrl }) => Effect.log("importing", Option.orElse(planFile, () => planUrl))
).pipe(
  // A usage mistake: shown with the command help.
  Command.validate(({ planFile, planUrl }) =>
    Option.isNone(planFile) && Option.isNone(planUrl)
      ? Effect.fail(new CliError.ValidationError({ message: "pass --plan-file or --plan-url" }))
      : Effect.void
  ),
  // A domain error: no help, and the command's error type becomes ConflictingSources.
  Command.validate(({ planFile, planUrl }) =>
    Option.isSome(planFile) && Option.isSome(planUrl) ? Effect.fail(new ConflictingSources()) : Effect.void
  )
)
```

Use your own tagged errors when the caller must tell failures apart, for example to map them to exit codes or JSON output. To tell an omitted flag from one passed with its default value (`--force=false`), declare it with `Flag.optional` and apply the default in the handler; once `withDefault` or a config fallback has filled the value in, presence is lost.

> **Migration:** `Command.withHandler` keeps the command's existing error type instead of replacing it with the new handler's. Code that annotates such a command with a narrower error type must widen the annotation, or pass the final handler to `Command.make` instead.

### Testing a command

`Command.runWith` is the seam: it takes explicit arguments, requires the same `Command.Environment` services as production (`FileSystem`, `Path`, `Terminal`, `Stdio`, `ChildProcessSpawner` — all supplied by `NodeServices.layer`), and writes help, version, and rendered errors through Effect's `Console` service. Inside `it.effect` that output lands in `TestConsole`, so a CLI test needs no process spawn and no stdout scraping.

```ts
import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { Console, Effect, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { TestConsole } from "effect/testing"

const grant = Command.make(
  "grant",
  { employee: Flag.String("employee"), shares: Flag.Int("shares") },
  ({ employee, shares }) => Console.log(`Granted ${shares} RSUs to ${employee}`)
)

const run = Command.runWith(grant, { version: "1.0.0" })

it.effect("runs the handler with parsed input", () =>
  Effect.gen(function*() {
    yield* run(["--employee", "e-42", "--shares", "1000"])
    assert.deepStrictEqual(yield* TestConsole.logLines, ["Granted 1000 RSUs to e-42"])
  }).pipe(Effect.provide(NodeServices.layer)))

it.effect("a bad value fails with ShowHelp carrying the structured cause", () =>
  Effect.gen(function*() {
    const result = yield* Effect.result(run(["--employee", "e-42", "--shares", "many"]))

    assert.isTrue(Result.isFailure(result))
    if (Result.isFailure(result) && result.failure._tag === "ShowHelp") {
      const [first] = result.failure.errors
      assert.strictEqual(first?._tag, "InvalidValue")
      assert.strictEqual(first?._tag === "InvalidValue" ? first.option : undefined, "shares")
    } else {
      assert.fail("expected a ShowHelp failure")
    }
    // Usage went to Console.log, the rendered error to Console.error.
    assert.strictEqual((yield* TestConsole.errorLines).length, 1)
  }).pipe(Effect.provide(NodeServices.layer)))
```

`NodeServices.layer` gives the command the real filesystem and terminal. When a test must be hermetic — no disk, no TTY, no child processes — assemble the environment from the in-memory pieces instead; the stubs below turn an unexpected terminal read or process spawn into a defect. When the command *should* prompt (a `withFallbackPrompt`, or `--wizard`), use [`TestTerminal.layer()`](./testing-dev-tooling#testterminal) as the `Terminal` instead and script the keystrokes; fallback prompts also need `TerminalCapabilities` provided with `canPrompt: true`, because the default is detected from the test process. A custom `Terminal.make` must supply every member, including `size` (a scoped queue of `{ columns, rows }` that starts with the current dimensions and receives each resize):

```ts
import { Effect, FileSystem, Layer, Path, Stdio, Terminal } from "effect"
import { ChildProcessSpawner } from "effect/process"

export const CliTestEnvironment = Layer.mergeAll(
  FileSystem.layerNoop({}), // operations you do not supply fail as NotFound (or die); `exists` answers false
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(Terminal.Terminal, Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die("this command must not watch the terminal size"),
    readInput: Effect.die("this command must not read keys"),
    readLine: Effect.die("this command must not prompt"),
    display: () => Effect.void
  })),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("this command must not spawn processes"))
  )
)
```

| What this proves | What it does not prove |
| --- | --- |
| parsing, defaults, fallbacks, handler wiring, and the typed failure for bad input | that the packaged binary starts, reads real `argv`, and exits with the right status — launch the built artifact once for that (see [Testing an Effect Application](../deep-dives/testing-an-effect-application#the-built-artifact-lane)) |

Assert on the structured error, not on the rendered help text: help tables are aligned by terminal display width (wide, emoji, combining, and zero-width graphemes), so exact column spacing is a formatter detail. Pass `renderErrors: false` alongside `version` when the embedding host owns error rendering. You still get a `Help` event with reason `"Implicit"` instead of `InvalidInvocation`, and the same `ShowHelp.errors` failure. To suppress or redirect built-in help, version, and invalid-invocation output, provide a [`CliOutput.Presenter`](#clioutput).

Use when you need a type-safe CLI application with subcommands, help generation, and shell completions.

## Flag

`effect/cli/Flag` — unstable

A `Flag<A>` is a typed parser for named CLI options (`--verbose`, `--shares 1000`). Flags are composable: chain `Flag.withDefault` to make optional, `Flag.optional` to get `Option<A>`, `Flag.withFallbackConfig` to satisfy from an environment variable when absent. Boolean flags: `--dry-run` alone means `true`; `--no-dry-run` negates it — rename that form with `Flag.withNegation("skip-dry-run")` or remove it with `Flag.withoutNegation` (both also change shell completions). An **omitted** boolean flag is not an implicit `false`: like every other flag it fails with `CliError.MissingOption` unless you add `Flag.withDefault(false)`, `Flag.optional`, or a config/prompt fallback. That makes absence uniform across flag types and lets a fallback chain decide it. The built-in global flags add their own `false` default.

```ts
import { Config } from "effect"
import { Flag, Prompt } from "effect/cli"

// Boolean: --dry-run / --no-dry-run
const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withAlias("n"),
  Flag.withDescription("Simulate without writing changes"),
  Flag.withDefault(false) // required when omitted unless given a default, optional, or fallback
)

// Integer: number of RSU shares
const shares = Flag.Int("shares").pipe(
  Flag.withAlias("s"),
  Flag.withDescription("Number of RSU shares"),
  Flag.withDefault(500)
)

// Constrained enum: target merit cycle
const cycleKind = Flag.Literals("kind", ["rsu", "option", "bonus"]).pipe(
  Flag.withDescription("Grant type"),
  Flag.withDefault("rsu" as const)
)

// Fall back to an env-var when the flag is absent
const hrisToken = Flag.Redacted("hris-token").pipe(
  Flag.withFallbackConfig(Config.Redacted("HRIS_API_TOKEN"))
)

// Redacted after parsing; command-line arguments themselves are still visible to the OS.
const apiSecret = Flag.Redacted("api-secret")

// Optional — yields Option<string>, None when omitted
const note = Flag.String("note").pipe(Flag.optional)

// Key-value map: --label team=eng --label region=us -> Record<string, string>
const labels = Flag.KeyValuePair("label").pipe(
  Flag.withDescription("Attach metadata labels to the grant")
)

// Fall back to an interactive prompt when the flag is absent and the terminal can prompt.
// Pass the Prompt directly — no callback wrapper needed.
const employeeId = Flag.String("employee").pipe(
  Flag.withFallbackPrompt(
    Prompt.String({ message: "Employee ID: " })
  )
)
```

### Flag constructors at a glance

Use `Flag.String`, `Boolean`, `Int`, `Finite`, `Date`, or `Redacted` for single values; `Literals` to keep the selected key and `ChoiceWithValue` to map keys to arbitrary values. `Path`, `File`, and `Directory` return absolute paths; `FileText`, `FileParse`, and `FileSchema` read the file. `KeyValuePair` collects repeated assignments. `Flag.Never` is a placeholder that cannot parse a value. `Flag.withHidden` removes a flag from help and completions, not from parsing.

### Validation, alternatives, and awkward values

```ts
import { Schema } from "effect"
import { Flag } from "effect/cli"

// Decode the parsed string with a compatible schema: bad input is a parse error,
// so the handler only ever sees a valid value.
const Email = Schema.String.check(
  Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: "Expected an email address" })
)
const approver = Flag.String("approver").pipe(Flag.withSchema(Email))

// Alternatives: try --plan-file, then --plan-url. The result is a union...
const planSource = Flag.File("plan-file", { mustExist: true }).pipe(
  Flag.orElse(() => Flag.String("plan-url"))
)

// ...or a Result: Success(file) or Failure(url). Either is a successful parse.
const planSourceTagged = Flag.File("plan-file", { mustExist: true }).pipe(
  Flag.orElseResult(() => Flag.String("plan-url"))
)

// An alternative chain can be optional as a whole: None when neither flag is present.
const optionalPlanSource = Flag.File("plan-file", { mustExist: true }).pipe(
  Flag.orElse(() => Flag.String("plan-url")),
  Flag.optional
)

const _ = [approver, planSource, planSourceTagged, optionalPlanSource]
```

| Situation | Behavior |
| --- | --- |
| Both alternatives are valid | the primary wins, regardless of argument order. To reject the combination, parse two optional flags and use [`Command.validate`](#validating-input-across-flags) |
| Neither flag of an `orElse` chain is given | the chain fails with `MissingOption` naming the *last* alternative; wrap it in `Flag.optional` or `Flag.withDefault` to make absence legal |
| The primary flag of an `orElse`/`orElseResult` chain is given an invalid value and the alternative is absent | fails with the primary's `InvalidValue`, even under `Flag.withDefault`: a default covers absence, not a bad value. A valid alternative still wins; when both are invalid, the error names the last one |
| `filter`, `filterMap`, `mapTryCatch`, or `withSchema` rejects the value an `orElse` chain selected | `CliError.ValidationError` with the validation message, not a defect |
| A `KeyValuePair` value contains `=` | only the first `=` splits: `--label note=a=b` yields `{ note: "a=b" }` |
| A value begins with `-` and parses as a number (`-3`, `-3.70`, `-2e5`) | parses as a value either way: `--delta -5` and `--delta=-5` both set `delta` to `-5` |
| A string flag's value begins with `-` but is not numeric | write it inline: `--note=-x`. The spaced form `--note -x` treats `-x` as another option, leaving `--note` without a value |
| A boolean flag is omitted | `MissingOption`, unless the flag has a default, is optional, or has a fallback |
| A positional value looks like a boolean literal | `--dry-run no` consumes `no` as `false`. Use `--dry-run -- no` to enable the flag and keep `no` positional. A negated flag such as `--no-dry-run` rejects an explicit boolean value |
| A single-valued flag is given twice (`--shares 1 --shares 2`) | rejected with `InvalidValue` (expected "at most 1 value") instead of keeping the first; use `Flag.atLeast`, `Flag.atMost`, or `Flag.between` to accept repeats. `KeyValuePair` flags still merge their occurrences |
| A short cluster with an inline value (`-Vn=3`) | split into `-V -n=3`; a single dash before a multi-character name (`-num=3`) is split the same way, so write `--num=3` |
| `--=value` | passed through as a plain value, not an empty-named flag |

### GNU-style optional flag values

`Flag.withOptionalValue(rawValue)` lets a **present** flag omit its value. The raw string is parsed and validated by the original flag. It does not make the flag itself optional; add `Flag.optional` or `withDefault` for absence.

```ts
import { Flag } from "effect/cli"

const color = Flag.Literals("color", ["auto", "always", "never"]).pipe(
  Flag.withAlias("c"),
  Flag.withOptionalValue("auto"),
  Flag.optional
)
// --color        -> Some("auto")
// --color=never  -> Some("never")
// absent         -> None
```

Explicit values **must use `=`**, including a short alias (`-c=never`). `--color never` leaves `never` for positional/subcommand parsing; the flag never consumes the next token. Help renders an optional-value form such as `--color [=choice]`.

**Metadata for documentation tools.** `Flag.annotate(key, value)` (and `Argument.annotate`) attaches a value under a `Context.Key`, for facts the parser cannot know, such as the environment variable behind a `withFallbackConfig` or a deprecation note. Annotations never affect parsing, help, or completions, and survive combinators applied before or after them; [`CommandSpec`](#commandspec) reports them.

Use when you need named `--` options for type-safe command configuration.

## Argument

`effect/cli/Argument` — unstable

Positional arguments share most constructors with flags, but `Argument<A>` and `Flag<A>` have different `Param` kinds. Use `--` to keep a token such as `-x` positional.

Arguments consume values in declaration order, without backtracking. Put an unbounded `Argument.variadic` last: it consumes everything left. A bounded `Argument.between(1, 2)` **can** precede another argument, but it takes two values if available, even if the next argument is required. Zero values with a positive minimum gives `MissingArgument`; a nonzero count below the minimum gives `InvalidValue`. Leftovers no parameter consumes give `UnexpectedArgument`.

```ts
import { Argument } from "effect/cli"

// Required positional: the employee ID to look up
const employeeArg = Argument.String("employee-id").pipe(
  Argument.withDescription("Employee ID (e.g. e-42)")
)

// Optional positional: an output file path
const outFile = Argument.String("output-file").pipe(
  Argument.optional   // yields Option<string>
)

// Variadic — collect zero or more employee IDs for a bulk operation
const employeeIds = Argument.String("employee-ids").pipe(
  Argument.variadic,
  Argument.withDescription("Employee IDs to process")
)

// Read a comp-plan JSON file directly from a positional path
const planFile = Argument.FileText("plan-path").pipe(
  Argument.withDescription("Path to the comp plan JSON file")
)

// Parse positional as a chosen enum value
const reviewAction = Argument.Literals("action", ["start", "close", "reopen"])
```

> **Tip:** Options can appear before or after positional arguments. If `grant` declared `employeeArg` instead of the `--employee` flag above, both `comp grant e-42 --shares 1000` and `comp grant --shares 1000 e-42` would work.

Variadic bounds and defaults interact. `Argument.variadic` accepts zero or more values, so omission already parses — to `[]` — and a `withDefault` placed after it never applies. Require at least one value, and the default becomes reachable:

```ts
import { Argument } from "effect/cli"

// Omitted -> [] (the default below is dead code)
const anyIds = Argument.String("employee-id").pipe(
  Argument.variadic,
  Argument.withDefault(["all"])
)

// Omitted -> ["all"]; given -> one or more ids
const idsOrAll = Argument.String("employee-id").pipe(
  Argument.atLeast(1),
  Argument.withDefault(["all"])
)

// Bounded: between one and five ids, no default
const fewIds = Argument.String("employee-id").pipe(Argument.between(1, 5))

const _ = [anyIds, idsOrAll, fewIds]
```

Use when the natural invocation uses positional subjects (file paths, resource IDs) rather than `--name <value>` flags.

## Param

`effect/cli/Param` — unstable

The shared machinery powering both `Flag` and `Argument`. `Param<Kind, A>` distinguishes `"flag"` from `"argument"`. Both modules expose `withDefault`, `optional`, `map`, `mapEffect`, `filter`, `withFallbackConfig`, `withFallbackPrompt`, `withSchema`, and repetition bounds. Only `Argument` directly exports `variadic`; use `Flag.atLeast(0)` for zero or more occurrences of a flag.

**Fallbacks handle missing input, not invalid input.** In `flag.pipe(Flag.withFallbackConfig(config), Flag.withFallbackPrompt(prompt), Flag.withDefault(value))` the order is CLI → configuration → interactive prompt → default. Missing config preserves the original missing-input error; malformed config becomes `InvalidValue` and stops the chain. An unavailable or cancelled prompt restores the missing-input error. Moving `withDefault` or `optional` to the front consumes absence before the other fallbacks can run. Put validation *after* the chain if it should check fallback values too.

Rarely imported directly in application code — use `Flag` and `Argument` instead. Relevant when building custom param combinators or reading the parsing internals.

- **Param.Single** — Leaf param backed by one `Primitive` value parser. Has a name, optional aliases, optional metavar for help text.

- **Param.Map / Transform** — Wraps a param with a pure or effectful transformation; implements `Flag.map`, `Flag.mapEffect`, `Flag.filter`.

- **Param.Optional** — Wraps a param, changing its result from `A` to `Option<A>`. Succeeds with `None` when the token is absent.

- **Param.Variadic** — Allows a param to appear 0–N (or min–max) times, collecting results into `ReadonlyArray<A>`.

`Param.annotate(key, value)` is the shared implementation of `Flag.annotate` and `Argument.annotate`; the values live on each `Single` node's `annotations`. `withDefault`, `withFallbackConfig`, and `withFallbackPrompt` record a structural `Param.Fallback` on their `Transform` node without evaluating it: `{ _tag: "Default", value }` for a literal default, and only the kind (`"DefaultEffect"`, `"Config"`, `"Prompt"`) for fallbacks that would have to run to be inspected. [`CommandSpec`](#commandspec) reads both.

Use when building abstractions over the CLI library — custom combinators that work for both flags and arguments, or inspecting param structure for documentation generation.

## Primitive

`effect/cli/Primitive` — unstable

`Primitive<A>.parse(raw)` returns an `Effect<A, string, Command.Environment>`. It is the surrounding `Param` that turns a failure string into a structured `InvalidValue` with the parameter name and rejected token. The framework derives shell completion types from `_tag`.

- **Primitive.String** — Identity: accepts any string.

- **Primitive.Boolean** — Accepts `true/false`, `yes/no`, `y/n`, `on/off`, and `1/0` (case-sensitive). The flag parser handles `--no-<flag>` negation.

- **Primitive.Int / Primitive.Finite** — Schema-validated integer and finite-number parsers.

- **Primitive.Date** — Requires a valid JavaScript `Date`, not a strict ISO-8601 spelling. A runtime can accept other formats or normalize an impossible date. Use a string with explicit validation when the input format matters.

- **Primitive.Choice** — Restricts value to a fixed string set; drives completion script's value list.

- **Primitive.Path** — `Primitive.Path(pathType, mustExist?)` resolves relative paths against `Path` and checks `FileSystem`. By default even `Flag.File` and `Argument.Directory` allow missing paths. Existing paths must match the requested kind (`"file"`, `"directory"`, or `"either"`). Pass `{ mustExist: true }` to the flag or argument constructor to require an existing path; `false` does not require absence.

- **Primitive.Redacted** — Returns `Redacted<string>`; this does not erase the original token from shell history or process arguments. Prefer configuration or a password prompt for secrets.

- **Primitive.FileText / FileParse / FileSchema** — Reads a file at the given path and returns its text, parsed INI/JSON/TOML/YAML, or Schema-decoded value. `FileParse()` infers from `.ini`, `.json`, `.toml`, `.yaml`, or `.yml`; `{ format }` overrides detection.

- **Primitive.KeyValuePair** — Splits one `KEY=VALUE` on the first `=`. Both sides must be nonempty. `Flag.KeyValuePair` and `Argument.KeyValuePair` require at least one pair and merge repeats into `Record<string, string>`; the last value for each key wins.

Use when inspecting what type a flag or argument represents (e.g. documentation generation or custom completion logic) — `_tag` is the canonical discriminant.

## Prompt

`effect/cli/Prompt` — unstable

`Prompt<A>` is an `Effect<A, Terminal.QuitError, Prompt.Environment>`: yield it directly in `Effect.gen`, chain with `Prompt.flatMap`, or collect with `Prompt.all`. Its environment is `FileSystem`, `Path`, and `Terminal`.

**Who starts the prompt matters.** `Flag.withFallbackPrompt` and `Argument.withFallbackPrompt` accept a prompt or an Effect building one. Only missing input and [`TerminalCapabilities`](#terminalcapabilities)`.canPrompt` together trigger it. If prompting is disabled the builder never runs. If the user quits a fallback prompt, parsing restores the original `MissingOption` or `MissingArgument`. A direct prompt and `--wizard` don't check `canPrompt` for you. A `QuitError` escaping an ordinary handler becomes an interruption in the runner; quitting `--wizard` prints a cancellation message and succeeds.

By default prompts and the wizard use `Prompt.Theme.colors` (stdout is a TTY and no nonempty `NO_COLOR`), independently of `TerminalCapabilities.canColor`. Turning colors off leaves cursor and redraw controls intact. `Prompt.succeed(value)` needs no terminal input.

```ts
import { Effect } from "effect"
import { Flag, Prompt } from "effect/cli"

// Text input — for capturing an employee's new title on promotion
const titlePrompt = Prompt.String({ message: "New job title: " })

// Password — masked input for the HRIS API token
const hrisTokenPrompt = Prompt.Password({ message: "HRIS API token: " })

// Yes/No confirm — guard a raise that exceeds the pay band
const confirmAboveBand = Prompt.Confirm({
  message: "Salary exceeds band midpoint by > 20%. Proceed anyway?",
  initial: false
})

// Select from a list — choose a performance rating
const ratingPrompt = Prompt.Select({
  message: "Performance rating",
  choices: [
    { title: "Exceeds expectations", value: "exceeds" },
    { title: "Meets expectations",   value: "meets" },
    { title: "Below expectations",   value: "below" }
  ]
})

// Toggle — approve or reject a raise recommendation
const approvalToggle = Prompt.Toggle({
  message: "Approve raise recommendation?",
  active: "approve",
  inactive: "reject",
  initial: true
})

// Multi-select — pick which comp components to adjust
const componentsPrompt = Prompt.MultiSelect({
  message: "Adjust compensation components",
  choices: [
    { title: "Base salary",  value: "base" },
    { title: "Bonus target", value: "bonus" },
    { title: "RSU grant",    value: "equity" }
  ]
})

// Chain prompts: an interactive raise-approval wizard
const raiseWizard = Effect.gen(function*() {
  const rating   = yield* ratingPrompt
  const approved = yield* approvalToggle
  if (approved) {
    const aboveBand = yield* confirmAboveBand
    return { rating, approved, aboveBand }
  }
  return { rating, approved, aboveBand: false }
})

// Ask only if --employee is omitted and the terminal can prompt.
// Pass the Prompt directly — no callback wrapper.
const employeeFlag = Flag.String("employee").pipe(
  Flag.withFallbackPrompt(Prompt.String({ message: "Employee ID: " }))
)
```

### Built-in prompt types

Use `Prompt.String` for text, `Prompt.Password` for masked input, and `Prompt.Hidden` for no echo (both secret prompts return `Redacted`). Choose `Confirm` or `Toggle` for booleans; `Select`, `AutoComplete`, or `MultiSelect` for choices; `Int`, `Number`, `Date`, `List`, or `File` for specialized input.

`Prompt.Custom(handlers)` runs a render/process/clear loop. `Prompt.Custom(events, handlers)` also listens to a `Queue.Dequeue<A, never>`: `process` receives a tagged `Input` (keystroke) or `Event` (queued value). Use this to redraw choices as results arrive without waiting for a keypress.

### Theming prompts

Prompt symbols and colors come from one `Prompt.Theme` — a `Context.Reference` whose default is built by `Prompt.makeTheme()` from platform-appropriate glyphs (Windows-specific fallbacks, not exclusively ASCII). Provide it once to restyle every prompt in the application; pass a partial `theme` to a single prompt to override it there. The per-prompt option wins over the context value.

```ts
import { Effect } from "effect"
import { Prompt } from "effect/cli"

// A message-less Select shows only the choices. AutoComplete still requires one.
const cyclePrompt = Prompt.Select({
  choices: [
    { title: "FY27 merit cycle", value: "fy27" },
    { title: "FY27 mid-year adjustment", value: "fy27-mid" }
  ]
})

// One prompt with a local override: a different mask character for this secret only.
const tokenPrompt = Prompt.Password({
  message: "HRIS API token",
  theme: { passwordMask: "•" }
})

const wizard = Effect.gen(function*() {
  const cycle = yield* cyclePrompt
  const token = yield* tokenPrompt
  return { cycle, token }
})

// Application-wide theme: plain ASCII markers for a terminal without Unicode glyphs.
const asciiTheme = Prompt.makeTheme({
  prefix: ">",
  pointer: ">",
  tick: "ok",
  checkboxOn: "[x]",
  checkboxOff: "[ ]"
})

const themedWizard = wizard.pipe(Effect.provideService(Prompt.Theme, asciiTheme))
```

Theme fields: `prefix`, `pointer`, `pointerSmall`, `ellipsis`, `tick`, `arrowUp`, `arrowDown`, `checkboxOn`, `checkboxOff`, `descriptionSeparator`, `passwordMask`, `toggleSeparator`, the `colors` switch, and `primaryColor`, `mutedColor`, `successColor`, `errorColor`, `submittedColor`. Empty markers such as `prefix: ""` omit their adjacent padding; empty separators still leave labels spaced apart.

`Prompt.Select` and `Prompt.MultiSelect` without a `message` show only the choices and, on submit, a tick followed by the selected titles. `Prompt.Date` clears the digit buffer on Tab, including when navigation wraps. `Prompt.AutoComplete` and `Prompt.File` accept `j` and `k` in a filter query. `Prompt.Int` and `Prompt.Number` keep a minus sign before a zero while typing, so **`Prompt.Number`** can submit `-0.05`. `Prompt.List` splits on `delimiter` (default `","`); `""` splits into individual UTF-16 code units.

Test prompts by scripting keystrokes with [`TestTerminal`](./testing-dev-tooling#testterminal): a prompt that still needs input when the script runs out fails with `Terminal.QuitError` rather than hanging. `Prompt.run` requires `FileSystem` and `Path` as well as `Terminal`.

Use when you want wizard-style interactive CLIs or need to prompt for a required value absent from the environment.

## HelpDoc

`effect/cli/HelpDoc` — unstable

The intermediate data structure for a command's help page. Captures description, usage line, flag/argument docs, inherited and global flag docs, subcommand listing, and examples — before any string formatting. Shared flags declared on ancestor commands arrive in `inheritedFlags` (rendered as an `INHERITED FLAGS` section), not in `flags`; `commandPath` and `globalFlagsScope` record where the command and its global flags are declared. Rendering is delegated to `CliOutput.Formatter`.

Use `HelpDoc` for presentation, not to infer parser requirements. Its flag aliases include dashes, and it marks boolean and global flags as not required even when omission would fail parsing. For example, a bare `Flag.Boolean` is required in [`CommandSpec`](#commandspec) and at runtime, not in `HelpDoc`.

```ts
import { Context, Option as O } from "effect"
import type { HelpDoc } from "effect/cli"

// HelpDoc is plain data — construct it manually for testing or tooling.
// Note: subcommands is ReadonlyArray<HelpDoc.SubcommandGroupDoc>, not a flat list.
const grantCommandHelp: HelpDoc.HelpDoc = {
  description: "Grant RSUs or options to an employee",
  usage: "comp grant [options]",
  annotations: Context.empty(),
  flags: [
    {
      name: "employee",
      aliases: ["-e"],
      type: "string",
      description: O.some("Employee ID (e.g. e-42)"),
      required: true
    },
    {
      name: "shares",
      aliases: ["-s"],
      type: "integer",
      description: O.some("Number of RSU shares to grant"),
      required: true
    },
    {
      name: "cliff",
      aliases: [],
      type: "string",
      description: O.some("Cliff period, e.g. 12mo"),
      required: false
    }
  ],
  args: [],
  globalFlags: [],
  subcommands: [],   // ReadonlyArray<SubcommandGroupDoc>
  examples: [
    {
      command: "comp grant --employee e-42 --shares 1000 --cliff 12mo",
      description: "Grant 1 000 RSUs with a 12-month cliff"
    }
  ]
}
```

The default formatter aligns the flag, argument, and subcommand tables by terminal *display* width rather than string length, so wide characters, emoji, combining marks, and zero-width graphemes in names or descriptions do not skew the columns. A custom formatter that pads with `String.prototype.padEnd` does not get that for free; test on the `HelpDoc` data rather than on padded output.

> **Migration:** a custom formatter that read ancestor shared flags from `HelpDoc.flags` must read them from `HelpDoc.inheritedFlags`.

Use when implementing a custom `CliOutput.Formatter`, generating Markdown documentation from the CLI tree, or building tooling requiring structured access to the help model.

## Completions

`effect/cli/Completions` — unstable

Shell completion script generator. Given a `CommandDescriptor`, `Completions.generate` returns a static completion script string for Bash, Zsh, Fish, or PowerShell (`"powershell"`). The built-in `--completions` flag also accepts `pwsh` as an alias for `powershell`; use the canonical name for programmatic generation.

Rarely called directly. `GlobalFlag.Completions` wires it automatically: `comp --completions bash` prints a script users can source. Completion-aware types (`choice`, `path`, `file`, `directory`) produce richer tab-completion suggestions automatically.

```bash
# Install completions for the comp-admin CLI (once)
comp --completions bash >> ~/.bash_completion
comp --completions zsh  >> ~/.zshrc
comp --completions fish > ~/.config/fish/completions/comp.fish
```

For PowerShell, save `comp --completions powershell > comp-completion.ps1` and dot-source the script from your profile (`. ./comp-completion.ps1`). Regenerate scripts after changing the command tree.

`Completions.fromCommand(command)` converts a command tree into a `CommandDescriptor` with shared flags, declared globals, aliases and negations, excluding hidden flags and unlisted subcommands. **It omits built-ins by default.** To match `--completions`, pass `{ builtIns: GlobalFlag.BuiltIns }` or your configured list. The descriptor keeps only reachable spellings: if a local `--version` shadows the built-in, the global can survive as `name: "v", short: true`. Supply aliases **without** dashes; the generator adds them.

```ts
import { Completions } from "effect/cli"

// Usually derive the descriptor from the command tree itself — handlers never run:
//   Completions.generate("comp", "zsh", Completions.fromCommand(compCommand))
// A hand-written descriptor works too:
const descriptor: Completions.CommandDescriptor = {
  name: "comp",
  description: "Compensation administration CLI",
  flags: [
    {
      name: "format",
      aliases: ["f"],
      description: "Output format",
      type: { _tag: "Choice", values: ["table", "json", "csv"] }
    }
  ],
  arguments: [],
  subcommands: [
    {
      name: "grant",
      description: "Grant equity to an employee",
      flags: [
        {
          name: "employee",
          aliases: ["e"],
          description: "Employee ID",
          type: { _tag: "String" }
        },
        {
          name: "shares",
          aliases: ["s"],
          description: "Number of RSU shares",
          type: { _tag: "Int" }
        },
        {
          name: "cliff",
          aliases: [],
          description: "Cliff period",
          type: { _tag: "String" }
        }
      ],
      arguments: [],
      subcommands: []
    },
    {
      name: "review",
      description: "Manage merit review cycles",
      flags: [],
      arguments: [],
      subcommands: [
        {
          name: "start",
          description: "Start a new merit review cycle",
          flags: [
            {
              name: "budget",
              aliases: [],
              description: "Approved merit budget in USD",
              type: { _tag: "Int" }
            }
          ],
          arguments: [],
          subcommands: []
        }
      ]
    }
  ]
}

const bashScript = Completions.generate("comp", "bash", descriptor)
const zshScript  = Completions.generate("comp", "zsh",  descriptor)
const fishScript = Completions.generate("comp", "fish", descriptor)
```

What the built-in `--completions` flag and `Completions.fromCommand` derive for you — and what a hand-written `CommandDescriptor` must therefore reproduce:

| Behavior | Detail |
| --- | --- |
| Subcommand aliases complete like the canonical name | the generated descriptor lists an aliased subcommand a second time under its alias, with the same flags and nested commands |
| Shared flags reach every descendant | flags declared with `Command.withSharedFlags` are included in each descendant's flag list |
| Choice values survive supported quoting contexts | values containing quotes, spaces, word-break characters, Unicode, or shell metacharacters are escaped for Bash (including Bash 3.2, without associative arrays), Zsh, and Fish; Bash still has partial-quote limitations for `!` inside an already-open double quote and apostrophes inside a mid-word single quote |
| Positional arguments and subcommands coexist in Zsh | a command that has both completes correctly |
| Repeatable flags keep completing | a flag under `Flag.atLeast`, `Flag.between` with a maximum above 1, or a `KeyValuePair` flag is still offered after its first use; the descriptor marks it `repeatable: true`, which a hand-written descriptor must set itself |
| Subcommand names may contain `:` | names such as `test:unit` complete in Bash and Zsh |
| Optional positionals are not required | an argument that is optional, or variadic without a positive minimum (`Argument.variadic`, `Argument.atLeast(0)`), is described as not required |
| `--completions sh` | accepted as an alias for `bash` |

Regenerate installed completion scripts after upgrading Effect; a script generated against an older command tree does not reflect flags or subcommands added since.

Use when you need programmatic completion script access. For normal CLIs, `GlobalFlag.Completions` handles it automatically. For a complete description of a command, including hidden flags and unlisted subcommands, use [`CommandSpec`](#commandspec).

## CommandSpec

`effect/cli/CommandSpec` — unstable

A projection of one command path of a `Command` tree into plain data, for documentation tooling: reference pages, man pages, JSON schemas, or a check that every config fallback is documented. Where [`Completions.fromCommand`](#completions) deliberately drops what a shell should not offer, `CommandSpec` keeps everything: hidden flags and unlisted subcommands are included and marked, primitive types are not collapsed, and each flag says where it is declared.

`CommandSpec.resolve(command, path, { builtIns? })` returns `Option<Spec>`. It is pure and synchronous: it runs no handler, prompt, `Config` lookup, or effectful default. `path` names commands from the root down, root first, exactly like `HelpDoc.commandPath`; only canonical names match, so an alias, an unknown segment, a different root name, or an empty path gives `Option.none()` rather than the nearest ancestor. `builtIns` defaults to `GlobalFlag.BuiltIns`; pass the list from your `CliConfig` when it differs, or `[]` to omit built-ins.

| `Spec` field | Contents |
| --- | --- |
| `path`, `name`, `alias`, `description`, `shortDescription`, `unlisted`, `annotations` | the resolved command; `examples` are resolved for this path |
| `flags` | local flags, then flags inherited through `withSharedFlags` from the root down, then global flags (built-ins first), in help order. A nearer flag hides an inherited one of the same name; a global flag is always listed |
| `arguments` | positional arguments in declaration order |
| `subcommands` | direct children with `name`, `alias`, `group`, `unlisted`, and descriptions; an alias is a field, not an extra entry |

Each flag carries `name`, `aliases` (without dashes), `description`, `hidden`, `type` (one variant per `Primitive`, such as `{ _tag: "Choice", values }` or `{ _tag: "Path", pathType }`), `typeName`, `metavar`, `required`, `fallbacks`, `variadic` (`{ min, max }` or `undefined`), `optionalValue`, `negation` (the effective `no-<name>` form of a boolean flag), `scope` (`Local`, `Inherited` with `declaredBy`, or `Global` with `declaredBy` and `kind`), and the `annotations` set with [`Flag.annotate`](#flag). Arguments carry the same facts except aliases, hidden, optional value, negation, and scope.

- **`required` ignores `Config` and `Prompt` fallbacks.** It says whether parsing fails when the entry is absent and nothing on its own path supplies a value, so a flag with `withFallbackConfig` is still `required`; render it from `fallbacks` as "required unless `$DB_URL` is set". `withDefault` and `optional` clear it, a bare boolean flag is required like any other, and a global action flag is never required.
- **`fallbacks` are structural.** They are `Param.Fallback` values in the order the parser consults them (innermost first): `{ _tag: "Default", value }` for a literal default, and only the kind for `DefaultEffect`, `Config`, and `Prompt`. The config key is not recoverable, which is what `annotate` is for.
- **Transformations are transparent and alternatives are split.** `map`, `withSchema`, and `filter` do not show up; a parameter built with `orElse` yields one entry per alternative, each with its own branch-local `required` and `fallbacks`.

```ts
import { Config, Context, Option } from "effect"
import { Command, CommandSpec, Flag } from "effect/cli"

const EnvVar = Context.Service<never, string>("docs/EnvVar")

const push = Command.make("push", {
  dbUrl: Flag.String("db-url").pipe(
    Flag.withFallbackConfig(Config.String("DB_URL")),
    Flag.annotate(EnvVar, "DB_URL")
  ),
  dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false))
})
const cli = Command.make("app").pipe(Command.withSubcommands([push]))

// One reference-table row per flag of `app push`, without running anything.
export const rows = Option.map(CommandSpec.resolve(cli, ["app", "push"], { builtIns: [] }), (spec) =>
  spec.flags.map((flag) => ({
    flag: `--${flag.name}`,
    type: flag.typeName,
    required: flag.required,
    env: Option.getOrUndefined(Context.getOption(flag.annotations, EnvVar)),
    default: flag.fallbacks.find((fallback) => fallback._tag === "Default")?.value
  }))
)
// Some([{ flag: "--db-url", type: "string", required: true, env: "DB_URL", default: undefined },
//       { flag: "--dry-run", type: "boolean", required: false, env: undefined, default: false }])
```

**Reach for it when** generating documentation or a machine-readable description of a CLI in a build step. For shell scripts use `Completions`, and for rendering `--help` use `HelpDoc`.

## GlobalFlag

`effect/cli/GlobalFlag` — unstable

Built-in and user-defined flags that intercept parsing before the normal handler runs. A global flag is either an `Action` (runs a side-effect and exits) or a `Setting` (provides a context service to the handler). Built-ins: `Help`, `Version`, `Wizard`, `Completions`, `LogLevel`.

1. **Resolve spellings and scope.** A local flag on the selected command or an inherited shared flag can shadow a global spelling. For example, a local `--version` still leaves `-v` for the built-in unless that alias is also taken. A global declared on one branch is not available on a sibling.
2. **Run the first present action in registration order**, not argument order. Global token and scope errors can prevent dispatch, but `--help` can skip missing required options and invalid setting values. Presence, not truthiness, triggers an action: even `--help=false` requests help.
3. **Otherwise parse and validate command input, then parse settings** and provide them to the handler. Every active setting is parsed, even if absent: give it a default or make it optional if omission is allowed. `--log-level` changes the handler's minimum log level, not the level used during parsing.

Constructors: `GlobalFlag.Action({ flag, run })` for action flags; curried `GlobalFlag.Setting(id)({ flag })` for setting flags. A setting is a `Context.Service` the handler can `yield*` to read the parsed value.

```ts
import { Effect } from "effect"
import { Command, Flag, GlobalFlag } from "effect/cli"

// --- Custom action flag: print the license and exit ---
const licenseFlag = GlobalFlag.Action({
  flag: Flag.Boolean("license").pipe(
    Flag.withDescription("Print license information"),
    Flag.withDefault(false)
  ),
  run: (_value, _ctx) => Effect.log("MIT License — Copyright 2025 CompAdmin Authors")
})

// --- Custom setting flag: dry-run mode as a context service ---
// GlobalFlag.Setting is curried: setting(id)({ flag })
const dryRunSetting = GlobalFlag.Setting("dry-run")({
  flag: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Simulate writes without committing changes"),
    Flag.withDefault(false)
  )
})

// Access a setting value inside a handler by yielding the setting object:
const grantCmd = Command.make(
  "grant",
  { shares: Flag.Int("shares") },
  Effect.fn(function*({ shares }) {
    // dryRunSetting is a Context.Service — yield it to get the boolean
    const isDryRun = yield* dryRunSetting
    if (isDryRun) {
      yield* Effect.log(`[dry-run] Would grant ${shares} shares`)
    } else {
      yield* Effect.log(`Granting ${shares} shares`)
    }
  })
)

// Attach the custom globals to the command
const grantWithGlobals = grantCmd.pipe(
  Command.withGlobalFlags([licenseFlag, dryRunSetting])
)
```

### Built-in globals

| Flag | Type | Effect |
| --- | --- | --- |
| `--help / -h` | Action | Renders help doc and exits |
| `--version / -v` | Action | Prints the root name and version (e.g. `comp v1.0.0`) and exits |
| `--wizard` | Action | Runs the interactive wizard for the selected command |
| `--completions <bash\|zsh\|fish\|powershell\|sh\|pwsh>` | Action | Prints completion script and exits (`sh` aliases `bash`; `pwsh` aliases `powershell`) |
| `--log-level <level>` | Setting | `all`, `trace`, `debug`, `info`, `warn` or `warning`, `error`, `fatal`, `none`. Omitted: `yield* GlobalFlag.LogLevel` gives `Option.none()` and leaves the minimum unchanged |

> **Note:** `GlobalFlag.BuiltIns` is ordered `Help`, `Version`, `Wizard`, `Completions`, `LogLevel`; the first present action wins. `Command.withGlobalFlags` attaches application-specific actions or settings to a command and its descendants.

`--wizard` asks for shared flags at a branch, lets you select a visible child, then prompts for the leaf command's flags and arguments. It prints a preview and asks whether to run it. **Keep parameter transforms free of side effects**: the wizard parses each supplied answer and the runner parses the generated arguments again on confirmation. `Command.validate` runs on the confirmed invocation.

The wizard needs a single underlying parameter for each prompt. `Flag.orElse` and `orElseResult` combine multiple parameters and cause a defect here. If you need both alternatives and wizard mode, use two optional flags with `Command.validate` instead.

- **Newly prompted secrets are masked.** A `Flag.Redacted` answer is collected with `Prompt.Password`, and the preview shows `<redacted>` while the real value is passed to the run. Do not put secrets in the preserved command prefix: it is echoed verbatim.
- **Values that look like flags are written inline.** A collected value beginning with `-` is emitted as `--delta=-5` rather than `--delta -5`, so the lexer cannot mistake it for a flag or for the `--` delimiter.
- **Already typed input is replaced, not repeated.** Flags and arguments typed for the selected command before `--wizard` are dropped from the printed command and asked for again; parent shared flags and subcommand names are kept. For a command without subcommands, positional answers follow a `--` separator, so they cannot be read as the value of a preceding boolean flag.

`--help` and `--version` print through `CliOutput.Presenter` and **succeed**. Without an action or a selected child, the parent's own handler runs if its input parses. Only a command without a handler falls back to implicit help (`ShowHelp` with no errors, exit code `0`).

Use when you need a flag that short-circuits command dispatch or provides context-level configuration to every handler in the tree.

## CliError

`effect/cli/CliError` — unstable

`Command.run` exposes `E | CliError.CliError`; `Command.runWith` explicitly excludes `Terminal.QuitError` from `E`. Both convert an escaping `QuitError` to interruption at runtime. Match on `_tag` when embedding the CLI; otherwise leave `ShowHelp` for `NodeRuntime.runMain` to use its exit code without logging the error again.

**The stage decides what to catch.** A `CliError` during normal argument parsing or [`Command.validate`](#validating-input-across-flags), even `UserError`, is presented with help and arrives inside `ShowHelp.errors`. Routing can report several problems; parameter parsing and validation stop at the first failure. A non-CLI validation error reaches the caller directly. Handler failures are not wrapped: the very same `UserError` raised in a handler reaches `catchTag("UserError", …)` without help. A rejected answer during wizard collection can also fail directly with `InvalidValue`, before the normal invocation.

**Give a domain error a user-facing message without wrapping it.** For a handler failure or non-CLI validation failure, define a string `[CliError.userMessage]` on your error. Unless `renderErrors: false`, `Command.run` renders it with the installed formatter and rethrows the *original* error, so `catchTag` on your own tag still works and `runMain` does not log it twice. `CliError.getUserMessage(error)` reads it.

```ts
import { Effect, Schema } from "effect"
import { CliError, Command } from "effect/cli"

class GrantExists extends Schema.TaggedError<GrantExists>()("GrantExists", { employee: Schema.String }) {
  override get [CliError.userMessage]() {
    return `${this.employee} already has a grant this cycle`
  }
}

// `comp grant` prints "ERROR  e-42 already has a grant this cycle" and fails with GrantExists.
const grant = Command.make("grant", {}, () => Effect.fail(new GrantExists({ employee: "e-42" })))

const _ = grant
```

| Error class | When it fires |
| --- | --- |
| `UnrecognizedOption` | A `--flag` was passed that no command recognises. Includes Levenshtein suggestions. |
| `DuplicateOption` | Thrown at construction if a child flag reuses a parent's **shared** flag name. A parent's ordinary local flag may reuse the name. |
| `ValidationError` | A `Command.validate`, `Flag.mapEffect`, or `Argument.mapEffect` rule rejected the parsed input; carries `message`. A validation that fails with your own error instead is not wrapped in `ShowHelp`. |
| `MissingOption` | A required flag was absent and had no default or fallback. |
| `MissingArgument` | A required positional argument was absent. |
| `UnexpectedArgument` | Extra positional arguments remained after parsing. |
| `InvalidValue` | A value failed Primitive parsing (e.g. "abc" for an integer flag), or a single-valued flag was repeated. |
| `UnknownSubcommand` | The first candidate doesn't match a child name or alias and the command takes no positional arguments. Suggestions omit unlisted commands. |
| `UserError` | Wraps a `cause` with an optional `userMessage`. Supply a safe message: absent or empty, it can fall back to the cause's string or `Error.message`. |
| `ShowHelp` | Nonempty `errors` for usage mistakes (exit code 1); empty `errors` for implicit help after parsing a handlerless command (exit code 0). Explicit `--help` succeeds. |

```ts
import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { NodeServices } from "@effect/platform-node"

const grant = Command.make(
  "grant",
  {
    employee: Flag.String("employee"),
    shares: Flag.Int("shares")
  },
  ({ employee, shares }) => Effect.log(`Granted ${shares} shares to ${employee}`)
)

const program = grant.pipe(
  Command.run({ version: "1.0.0" }),
  // Bad input surfaces as ONE ShowHelp; the structured causes are in `errors`.
  // Command.run has already printed the help page and the rendered errors.
  Effect.catchTag("ShowHelp", (help) =>
    Effect.forEach(help.errors, (error) => {
      switch (error._tag) {
        case "InvalidValue":
          return Effect.logWarning(`bad value for ${error.kind} "${error.option}"`, {
            value: error.value,
            expected: error.expected
          })
        case "MissingOption":
          return Effect.logWarning(`required flag missing: --${error.option}`)
        default:
          return Effect.logWarning(`cli parse failure: ${error._tag}`)
      }
    }, { discard: true })),
  // Catch ShowHelp only when this embedding must recover; otherwise let
  // NodeRuntime.runMain take the exit code from the error.
  Effect.provide(NodeServices.layer)
)
```

Use when embedding a CLI runner in a larger Effect program and needing to distinguish parse errors, user errors, and help requests, or when asserting on specific error conditions in tests.

## CliOutput

`effect/cli/CliOutput` — unstable

Two services decide what built-in CLI output looks like and where it goes. `CliOutput.Formatter` is the renderer: it turns help documents, errors, and version strings into text; override it with `CliOutput.layer(myFormatter)`. `CliOutput.Presenter` is the sink: `Command.run` / `runWith` hand it an event (`Help` with reason `"Requested"` or `"Implicit"`, `InvalidInvocation` with the help document and errors, or `Version`) instead of writing to the console itself; override it with `CliOutput.layerPresenter(presenter)`.

`HelpDoc` is the data; the Formatter renders it; the Presenter decides whether and where to print it. Swap the formatter for colourless output, Markdown, or JSON; swap the presenter to keep stdout clean for machine-readable results, send usage errors to stderr, or silence help in an embedding host. Presenting never changes the result: implicit help and invalid invocations still fail with `CliError.ShowHelp`. `--completions` scripts, wizard output, and `CliError.userMessage` renderings bypass the presenter.

`CliOutput.defaultPresenter` writes help and version to `Console.log`, and on an invalid invocation the help to `Console.log` and the errors to `Console.error`. Without an installed `Formatter`, it uses the default formatter colored according to [`TerminalCapabilities`](#terminalcapabilities)`.canColor`, so `NO_COLOR`, `FORCE_COLOR`, and `TERM=dumb` are honored. By contrast, calling `defaultFormatter()` directly or reading the unprovided `Formatter` reference uses stdout TTY and `NO_COLOR` detection. Pass `colors` explicitly for deterministic output.

`CliOutput.defaultFormatter({ colors?, inheritedFlags?, globalFlags? })` takes `"full"` (default), `"summary"`, or `"none"` for the `INHERITED FLAGS` and `GLOBAL FLAGS` sections of subcommand help. `"summary"` replaces the section with a pointer such as `Run 'comp --help' for inherited flags`; a command that declares global flags always lists them in full.

`CliOutput.displayWidth(text)` exposes the built-in help/table terminal-cell measurement for custom formatters. It ignores ANSI escapes, handles combining/zero-width characters, and accounts for wide graphemes: use it rather than `text.length` or `padEnd` when aligning terminal columns. Its `Intl.Segmenter` is created on the first measurement, so commands that never render aligned text do not pay that start-up cost.

```ts
import { Console, Effect } from "effect"
import { CliOutput } from "effect/cli"

// Plain text, and subcommand help that points at the parent instead of repeating its flags.
const plainFormatter = CliOutput.defaultFormatter({
  colors: false,
  inheritedFlags: "summary",
  globalFlags: "summary"
})

const program = Effect.gen(function*() {
  const fmt = yield* CliOutput.Formatter
  // Manually format a version string
  console.log(fmt.formatVersion("comp", "1.0.0"))
}).pipe(
  Effect.provide(CliOutput.layer(plainFormatter))
)

// Keep stdout for results: usage errors go entirely to stderr; everything else is unchanged.
const StderrPresenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? Effect.gen(function*() {
        const formatter = yield* CliOutput.Formatter
        yield* Console.error(formatter.formatHelpDoc(event.helpDoc))
        yield* Console.error(formatter.formatErrors(event.errors))
      })
      : CliOutput.defaultPresenter.present(event)
})

// Custom formatter — emit JSON for machine-readable help tooling
const jsonFormatter: CliOutput.Formatter = {
  formatHelpDoc:  (doc)           => JSON.stringify(doc, null, 2),
  formatCliError: (err)           => JSON.stringify({ error: err._tag, message: err.message }),
  formatError:    (err)           => JSON.stringify({ error: err._tag, message: err.message }),
  formatVersion:  (name, version) => JSON.stringify({ name, version }),
  formatErrors:   (errs)          => JSON.stringify(errs.map((e) => ({ tag: e._tag, message: e.message })))
}

const _ = [program, StderrPresenter, jsonFormatter]
```

Use when you need colourless CI output, machine-readable help (JSON/Markdown), or control over where built-in help and errors are written — override the formatter or presenter rather than post-processing printed strings.

## TerminalCapabilities

`effect/cli/TerminalCapabilities` — unstable

A `Context.Reference` of `{ canColor, canAnimate, canPrompt }` for the current process. Built-in `Command` help, version, and error output follows `canColor` (unless you install a `CliOutput.Formatter`), and fallback prompts from `Flag.withFallbackPrompt` / `Argument.withFallbackPrompt` run only when `canPrompt` is `true`. Use `canAnimate` to decide whether to redraw a progress indicator. To disable interactive mode completely, also remove `GlobalFlag.Wizard` through `CliConfig` and guard direct prompts.

**Detection.** `TERM=dumb` clears all three. Otherwise a non-empty `NO_COLOR` disables color and wins over `FORCE_COLOR`. Nonempty `FORCE_COLOR` forces color even off a TTY, except `0` and `false` (case-insensitive), which leave normal TTY detection in place. `canAnimate` needs stdout to be a terminal, and `canPrompt` needs both stdin and stdout to be terminals. The default is detected from `process` on first read (all `false` without a `process` global). `TerminalCapabilities.layer` detects through `ConfigProvider` and `Stdio` instead; provider faults become defects, not typed failures.

```ts
import { Effect } from "effect"
import { Command, Flag, Prompt, TerminalCapabilities } from "effect/cli"

const grant = Command.make(
  "grant",
  { employee: Flag.String("employee").pipe(Flag.withFallbackPrompt(Prompt.String({ message: "Employee ID: " }))) },
  ({ employee }) => Effect.log(`granting to ${employee}`)
)

// Disable colors and fallback prompts: missing --employee yields ShowHelp containing MissingOption.
const nonInteractive = Command.run(grant, { version: "1.0.0" }).pipe(
  Effect.provideService(TerminalCapabilities.TerminalCapabilities, {
    canColor: false,
    canAnimate: false,
    canPrompt: false
  })
)

// Application output can share the same answer.
const banner = Effect.gen(function*() {
  const { canColor } = yield* TerminalCapabilities.TerminalCapabilities
  return canColor ? "\u001b[1mcomp\u001b[0m" : "comp"
})

const _ = [nonInteractive, banner]
```

**Reach for it when** a CLI must behave correctly in CI, pipes, and dumb terminals, or when your own output should color and animate under the same rules as the built-in help.
