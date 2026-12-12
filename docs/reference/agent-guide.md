# Using the Handbook from an Agent

Check the project's installed `effect` version. Open that edition's `llms.txt` for a task or `effect-4-modules.md` for a known module. Follow the link to the relevant Markdown section, then check its imports, requirements and failure channel before adapting an example.

## The one rule: fetch Markdown, never HTML

Every page of this site exists twice at the same path: the rendered HTML route and a Markdown twin with `.md` appended. `/data/schema` is a web page; `/data/schema.md` is the same content as plain Markdown. The landing page `/` is `/index.md`, and a section landing such as `/deep-dives/` is `/deep-dives/index.md`.

Always request the twin:

- It omits the navigation, styling and client scripts.
- Its headings carry the same anchors as the HTML, so `/data/schema.md#schemaissue` and `/data/schema#schemaissue` name the same section.
- Every internal link inside a twin already points at another twin, so following links never lands you on HTML.
- The first line is an HTML comment naming the page, the audited Effect release, and the three agent entry points (`llms.txt`, the module index, and this guide).

The HTML pages advertise the same thing for crawlers: each one carries `<link rel="alternate" type="text/markdown">` to its twin and `<link rel="describedby">` to `llms.txt`, and `robots.txt` repeats the entry points. If you are reading HTML, you have taken a wrong turn — append `.md` and fetch again.

Long twins (eight or more top-level sections) open with a generated **Contents** line listing every section with its anchor, so you can decide what to read before reading it.

## Match the edition to the installed Effect version

Each edition covers one Effect `major.minor` and names the exact patch audited. The root serves the newest edition. A path such as `/4.1/data/schema.md` keeps a lookup in the 4.1 edition even when a new minor ships.

Before reading anything else:

1. Read the installed version from `node_modules/effect/package.json`.
2. Take its `major.minor` and fetch that edition's `llms.txt`, for example `/4.0/llms.txt` for `effect@4.0.3`.
3. If that path is missing, fetch `/versions.json` at the site root. It lists every published edition with its `effectVersion`, audit date, status (`latest` or `frozen`), and the URLs of its `llms.txt`, module index, and catalog. Use the highest listed edition below yours **within the same major**; editions of different majors describe different libraries and are never interchangeable.
4. Compare the audited patch with the installed one. If they differ, check the exact exports and signatures locally, especially for experimental APIs. If there is no compatible edition, use the installed source directly. State which version supports the answer.
5. Upgrading, or reading code written against an older pin? Read the [Release History](release-history) entries above that version: each one lists what changed in Effect and links the section that now owns it.

Every edition's `llms.txt` opens with its own edition and release and has an **Editions** section linking to the others, so you can correct course from any entry point. A frozen edition is rebuilt from its git tag, never edited, so what you read there will not change under you; the HTML pages of a frozen edition show a banner pointing at the newest handbook, but the Markdown twins do not.

## Which artifact to fetch for which task

Start at `llms.txt`. It is a few thousand words, lists every page and bundle with its current word count, and maps common intents to the exact section that answers them. From there, pick by task:

| Task | Fetch | Why |
| --- | --- | --- |
| Get oriented, or plan work that spans several areas | `effect-4-essentials.md` | Brief descriptions of concise pages and sections with links to the full text. |
| "Which primitive do I use for X?" | `llms.txt` → the **Intent and primitive map**, then the linked section | One hop to the canonical paragraph, with alternatives listed next to it. |
| Decide between two or three similar tools | [Choosing Effect Primitives](./choosing-effect-primitives) | Contrastive tables by error channel, lifetime, backpressure, durability, and distribution. |
| Look up one module by name | `effect-4-modules.md` (or `.json`) | Alphabetical and per-area list of every module section with import path, stability badge, and twin anchor. |
| Work inside one subsystem for a while | The matching domain bundle `effect-4-{core,web,concurrency,distributed,ai}.md` | All pages that subsystem needs, pre-concatenated, with cross-links already rewritten to twins. |
| Review or generate code across the whole library | `effect-4-handbook.md` (identical to `llms-full.txt`) | Every concise page in full, in reading order, plus compact deep-dive summaries. |
| Program against the handbook (tooling, RAG, evaluation) | `effect-4-catalog.json`, `effect-4-examples.json`, `effect-4-modules.json` | Stable ids, task aliases, selection boundaries, and every example's disposition and hash. |
| Diagnose a compiler error or runtime symptom | [Troubleshooting](../troubleshooting/troubleshooting-and-anti-patterns); for code to search for, [Generated-Code Anti-Patterns](../troubleshooting/anti-patterns) | Symptom → cause → fix tables, searchable by the exact diagnostic text. |
| Produce a complete program | A page under `recipes/` | Each recipe is a single runnable file that the harness executes with asserted output. |
| Understand how pieces compose into an application | A page under `deep-dives/` | Long-form; excluded from the aggregate and bundles on purpose. Fetch one only when the task needs the connected tutorial. |

Budget roughly 1.3 tokens per word for prose pages and more for code-heavy pages; `llms.txt` gives the word counts so you can choose before fetching. Prefer one page over one bundle, the essentials over a bundle when you need breadth, and anything over the aggregate.

## Reading the capability catalog

`effect-4-catalog.json` is the structured form of the handbook's selection guidance. Each entry in `capabilities` describes one thing an agent might reach for:

| Field | Meaning |
| --- | --- |
| `id` | Stable identifier such as `effect.program` or `ai.mcp-approval`. Cite it in tooling; it does not change when prose moves. |
| `kind` | `decision`: a choice among alternatives. For modules use the module index; for runnable examples use `snippets`. |
| `domain` | Topic listed in `domains`. Several topics can share one bundle. |
| `symbols`, `imports` | Use each group in `imports`, not just `importPath`. For `Effect.map`, import `Effect` and access its `map` member. A `typeOnly: true` group names types, such as `SchemaAST.ParseOptions`, with no runtime value. |
| `stability` | `stable`, `unstable` or `experimental`; `mixed` spans contracts and `satellite` indicates a companion package. Check the individual export's `@stability`. |
| `tasks` | Natural-language aliases for the intent. Match the user's words against these before matching symbol names. |
| `summary`, `chooseWhen`, `avoidWhen`, `alternatives` | The selection boundary, with `alternatives` naming other capability ids to compare against. |
| `errorChannel`, `requirements`, `lifetime`, `platform` | What lands in `E`, what `R` demands, how the value is scoped or cancelled, and whether it is portable or host-specific. |
| `since` | `availableBy` records the audited release in which the capability is known to exist. It does not claim the historical introduction release. |
| `page`, `anchor` | Resolve `page` relative to the edition root. It already ends in `.md`. Find the heading identified by `anchor` within it. |
| `snippetIds` | Ids into the top-level `snippets` array of runnable examples; empty means the entry points only at its reference section. |

For example, **two readers show the previous account's ticket**. Look up `ui.shared-state` for what resets when the service changes and `ui.remote-data` for what identifies a cached read. Follow `ui-rpc-account-cache` from `snippetIds` to `snippets`. Its `source` starts with `docs/`; remove that prefix to fetch the [worked example](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account) from the edition root. The assertion checks the new account's data and the number of calls. An assertion about calls alone could pass while both readers showed the wrong record.

## Reading the example inventory

`effect-4-examples.json` lists every fenced TypeScript example in the handbook with its `source`, `heading`, line range, `sha256`, `sourceForm`, and `disposition`. Source form answers what you must supply:

- `self-contained` — no declared application values, local imports, or contextual fixture. This is complete source, not a guarantee of a runnable application: dependencies, host APIs, configuration, or external services may still be needed, and defining an Effect does not execute it.
- `fragment` — supply the declared application values, local modules, or named fixture before using it.
- `illustrative` — pseudocode or an intentional type error.

The site and offline handbook show the source form and a validation label above each TypeScript fence. Here is how the inventory's `disposition` maps to that label:

- `compile` (**Type-checked**) passes isolated strict TypeScript and strict Effect diagnostics. The harness also tries to execute these fences, but declared placeholders, host dependencies or blocked network calls can prevent execution. A successful run may only define a function.
- `contextual` (**Type-checked with fixture**) passes the same checks inside one named tracked fixture (`fixture`), which supplies surrounding declarations the fence refers to. Expect to add those declarations yourself.
- `run` (**Runtime assertion**) compiles and runs with an asserted result (`runtimeCheckId`). Choose these examples, including the recipes, when the outcome matters.
- `pseudocode` — visibly labelled architectural sketches; never paste them as code.
- `invalid` — intentionally wrong code that must produce one precise TypeScript diagnostic, shown to teach what the compiler rejects.

The inventory declares the checks each example must pass; it does not embed pass/fail results. Validation evidence is regenerated by the repository's `pnpm docs:examples` gate on every change.

## Citing and quoting

Cite a section as its edition's Markdown URL plus anchor, for example `/4.1/foundations/core-runtime-execution.md#effect`. Copy the anchor from the module index or catalog. A URL fragment identifies a heading; it does not limit the HTTP response to that section.

When quoting a code fence, quote the whole fence. The examples are validated as units; a trimmed fragment may drop the import or the type annotation that made it compile.

State the audited release when a claim could change between versions. Read it from the twin's header or the catalog's `handbook.effectVersion` and `handbook.auditedAt` fields.

## When the handbook is not enough

The handbook groups related APIs and gives representative examples. When a detail is missing:

1. **The installed package is the ground truth.** `node_modules/effect/AGENTS.md` carries the maintainers' coding conventions and `node_modules/effect/ai-docs/src` their topic-organized examples; both match the version actually installed. Prefer them over any copy of the documentation that may describe a different version, this one included.
2. **Check the export map and declarations.** Resolve the public path in the package's `package.json` and follow re-exports in `dist/`. For a default, cancellation rule or ordering guarantee, read the implementation or run a small test against the installed package.
3. **Check stability before relying on it.** `unstable` APIs may gain features in a patch release and break in a minor release; `experimental` ones may break in a patch release. The badges on this site were derived from the audited source, not from the import path, since Effect 4 has no `unstable/` path segment.
4. **Report drift.** If the installed source contradicts the handbook, the handbook is wrong or stale. The twin header tells you the release it was audited against.

## Drop-in instructions for your agent

Paste this block into the project's `AGENTS.md`, `CLAUDE.md`, or equivalent and replace the host with the site you are reading. Everything it says is enforceable with a plain HTTP client.

```md
## Effect 4 reference

Use the Effect 4 Handbook at https://HOST/ for Effect questions. Rules:

1. Fetch Markdown, never HTML. Use `/data/schema.md` for `/data/schema` and `index.md` for a path ending in `/`.
2. Use the edition for the installed version: read `node_modules/effect/package.json`, take `major.minor`, and prefix every path with it (`https://HOST/4.0/llms.txt` for effect 4.0.x). https://HOST/versions.json lists the published editions; never use an edition from a different major.
3. Start at that edition's `llms.txt`. Use its "Intent and primitive map" to find the exact section; use its `effect-4-modules.md` when you already know the module name. Take page URLs from those lists — never guess a path.
4. For breadth, read `effect-4-essentials.md` (a linked outline of the concise pages); otherwise fetch one page or one domain bundle (`effect-4-core.md`, `-web`, `-concurrency`, `-distributed`, `-ai`). The aggregate `effect-4-handbook.md` summarizes deep dives. Fetch a deep dive's own Markdown for its examples.
5. Before writing code, check the "Effect 3 names that do not exist in Effect 4" list at the top of `llms.txt` (for example `Effect.catchAll` is `Effect.catch`, `Layer.scoped` is `Layer.effect`, and there is no `@effect/platform`).
6. Prefer `sourceForm: "self-contained"` examples from the edition's `effect-4-examples.json` when you need complete source, and `run` recipes when you need asserted behavior. `compile` alone does not mean runnable; supply application values for fragments. Treat pseudocode as sketches and invalid examples as counter-examples.
7. For code, follow the catalog's `imports` groups. Check names and signatures against the installed package when the patch differs. The installed package wins on discrepancies.
8. Cite sections as `<edition>/<twin path>#<anchor>` and name the audited release from the twin's first line.
```

The repository also ships the same protocol as an installable skill at `.agents/skills/use-effect-4-handbook/SKILL.md`, for agent frameworks that load skills from a directory.

## What the generated artifacts are

All of these are produced from the Markdown under `docs/` by the repository build and published at the site root. None is edited by hand.

| Artifact | Contents |
| --- | --- |
| `llms.txt` | The routing index: entry points, domain bundles with word counts, the intent and primitive map, and every page with its description and size. |
| `llms-full.txt` | Byte-identical to `effect-4-handbook.md`, published under the name the `llms.txt` convention expects. |
| `effect-4-handbook.md` | Every concise page in reading order plus compact deep-dive architecture summaries. |
| `effect-4-{core,web,concurrency,distributed,ai}.md` | Focused bundles; every capability-owning page appears in at least one. |
| `effect-4-modules.md` / `.json` | Every module section with import path, stability, page, and anchor. |
| `effect-4-catalog.json` | The capability catalog described above. |
| `effect-4-examples.json` | The example inventory described above. |
| `<page>.md` | The Markdown twin of each page, with header, optional contents line, and links rewritten to twins. |
| `effect-4-handbook.html` | A self-contained offline copy of the whole site for humans; agents should not fetch it. |
| `versions.json` | Every published edition — id, exact Effect version, audit date, `latest` or `frozen`, and the URLs of its `llms.txt`, module index, and catalog. Served at the site root and inside every edition. |
| `robots.txt`, `sitemap.xml` | Crawl policy pointing at the entry points above; the sitemap is emitted for production builds with a public URL. |
