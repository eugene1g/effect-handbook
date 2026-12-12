# User Interfaces with effect/ui

In `effect/ui`, clicking Save produces a **message**. A pure `update` decides what changes in the Model and which **Command** to run. The runtime executes the Command and routes its result back to the component. The **view** describes what to display from the Model, props, shared state and watched **Queries**. A host renders that description to the DOM, a test tree, a terminal or a native surface. No React runtime is required for the HTML host.

**Experimental:** pin the exact `effect` version, including the patch. Enable `strict` and `exactOptionalPropertyTypes` so TypeScript can infer the component's requirements at mount. For a working example, [build and test a ticket desk](../deep-dives/effect-ui-shared-state-and-remote-data) with a shared provider, RPC data and conflicting edits.

## Import paths

| Import | Holds |
| --- | --- |
| `effect/ui` | The host-neutral core: [`Component`](#component), [`View`](#view), [`Command`](#command), [`Query`](#query), [`Subscription`](#subscription), [`Route`](#route), [`Router`](#router), [`Mount`](#mount), and the modules below them |
| `effect/ui/html` | The HTML vocabulary, browser host and router, server rendering, hydration and Markdown. The [Vite plugins](#server-rendering-and-hydration) have separate subpaths. |
| `effect/ui/kit` | Headless, accessible components such as `Dialog`, `Menu`, `Select`, `Tabs`, `ToastProvider` and `Combobox` ([kit](#headless-components-effect-ui-kit)) |
| `effect/ui/testing`, `effect/ui/html/testing` | `TestHost`, `Story`, `Scene`, `Play`, `Case`, `Locator`, `TestQuery`, and the HTML test steps ([testing](#testing-components)) |
| `@effect/ui-devtools` | The message-log overlay, time travel, and an MCP server for agents ([DevTools](#devtools-and-other-hosts)) |
| `@effect/ui-native` | React Native vocabulary and Fabric host, without React |
| `@effect/ui-opentui` | OpenTUI terminal vocabulary and host |

## Choosing effect/ui

Use `effect/ui` when the whole interface is yours to build in Effect: a browser app, a server-rendered site, a terminal app, or a React Native app, where you want the Model, the side effects, the data cache and the routes to be typed, testable values with requirements checked at compile time. Use [Atom](../systems/reactivity-atom) with `@effect/atom-react` (or the Vue and Solid bindings) when the app is already written in React or another framework and you want Effect-powered reactive state inside it; see [framework bindings](../systems/reactivity-atom#framework-bindings). The two meet in [`UiAtom`](#uiatom), which lets an `effect/ui` component read and write an existing `Atom`.

| You need | Use | Not |
| --- | --- | --- |
| A screen with its own state and messages | [`Component.define(...).make(...)`](#component), or `Html.component` for HTML | Mutable fields on a class |
| A side effect started by a click or by `init`: save, copy to the clipboard, focus a field | A [`Command`](#command) returned from `update` with `$.run` | Running an Effect inside `update` or `view` |
| Server data shared by several components, cached, deduplicated, refetched when stale | A [`Query`](#query) listed in a component's `queries` | One Command per component that fetches the same thing |
| A mutation that refreshes or patches cached data | `Command.Service` with `invalidates`, `optimistic` and `writes` | Invalidating by hand after each save |
| Something that runs *while* a condition holds: a timer, a socket, a document key listener | A [`Subscription`](#subscription) | A Command that never ends |
| Work tied to a rendered element: drawing on a canvas, a third-party widget | A [`Mount`](#mount) on the element | Reading the DOM in a Command |
| URL-driven pages, links, back and forward | [`Route.union`](#route) plus a [`Router`](#router) Layer | Parsing `location.pathname` |
| A stack of screens that stay mounted under the current one (terminal, native) | [`RouterStack`](#routerstack) | Re-creating the previous screen on Back |
| Form fields with rules and error state derived from what the user did | [`Validation`](#validation) | Storing errors in the Model |
| Long lists | `VirtualList` / `VirtualGrid` from the kit, built on [`Virtualizer`](#virtualizer) | Rendering every row |
| An accessible dialog, menu, select, tabs, toast | [`effect/ui/kit`](#headless-components-effect-ui-kit) | Hand-written ARIA and focus management |
| Server-rendered HTML that the browser takes over | `HtmlServer.renderToHtml` + `HtmlHydrate.hydrate`, or the Vite plugin ([SSR](#server-rendering-and-hydration)) | Rendering twice and replacing the DOM |
| Unit tests of `update` without a host | [`Story`](#testing-components) | Mounting a browser |
| Tests that click through a rendered tree with real Commands and Layers | `Play` on `TestHost` | A headless browser for every test |
| Watching messages, Models and Command runs during development | `MessageLog` plus `@effect/ui-devtools` | `console.log` in `update` |

How the pieces fit: a component's definition lists Schemas and, optionally, the `queries` it watches, the shared state it `reads`, its `slots` and bound `children`. `make` adds `init`, `update`, `view`, and optionally `subscriptions` and `head`. A view places child components by calling them, `Child(h, { key, props })`; children talk up through `events` and down through props. The [`Renderer`](#renderer) mounts the tree on a host Layer, which supplies the element vocabulary (`Html`, `Native`, `OpenTui`) and the platform services. `Component.provide` attaches Layers to a subtree, and a [`Feature`](#feature) lets a parent render a component through a service so the implementation can be swapped. The [`MessageLog`](#messagelog) records every update and lifecycle step, which is what the tests and DevTools read.

## Component

`effect/ui/Component` — experimental

A component is built in two steps. `Component.define` takes the name and Schemas: `props` (optional), `model`, `message`, `events` (optional), and optionally `queries`, `reads`, `shares`, `slots`, `children` and `restore`. `.make` on the definition takes:

- `init($)`: the first Model, or a step such as `$.set(model).run(command)`. `$.props` holds the props.
- `update($, message)`: a function, or a record with one handler per message `_tag`. It returns either a plain Model or a **step** built from `$`: `$.set(model)`, `$.evolve({ field: value | (old) => new })`, `.run(...commands)`, `.emit(...events)` to the parent, `$.send(provider, message)` to a shared-state provider above, `.loadMore(name)` / `.reset(name)` for infinite queries, and `.viewTransition(types)` to animate the resulting DOM update.
- `view(h, model)`: the view tree. `h.props`, `h.queries.<name>` (an `AsyncResult`), `h.reads.<name>` and `h.isRunning(Command, args?)` are available on `h`.
- `onPropsChange(props, previous)` (optional): turns a props change into a message for `update`, or `undefined` for none, so the Model can follow the new props before the next render. Mounting and equal props send nothing.
- `subscriptions({ model, props, queries })` and `head({ model, props, queries })` (both optional).

`update` and `view` must stay pure; everything effectful is a Command, a Subscription, a Query or a Mount. The component's type parameter `R` collects the services its Commands, queries and features need, never what *their* implementations need. Host vocabularies wrap `define`: `Html.component`, `Native.component` and `OpenTui.component` put that host's element names on `h`, and `Component.withElements` builds such a constructor for a custom host. A definition's `logic` gives a view-less component that several hosts can finish.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const Todo = Schema.Struct({ id: Schema.String, title: Schema.String, done: Schema.Boolean })

declare const fetchTodos: Effect.Effect<ReadonlyArray<typeof Todo.Type>>
declare const saveDone: (id: string, done: boolean) => Effect.Effect<void>

class ListTodos extends Query.Service<ListTodos>()("todos/ListTodos", {
  success: Schema.Array(Todo),
  staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(() => fetchTodos)
}

class SetDone extends Command.Service<SetDone>()("todos/SetDone", {
  args: { id: Schema.String, done: Schema.Boolean },
  // The cache refetches ListTodos after each run; the optimistic patch shows the change at once.
  invalidates: () => [ListTodos],
  optimistic: ({ id, done }) => [
    ListTodos.patch({}, (todos) => todos.map((todo) => (todo.id === id ? { ...todo, done } : todo)))
  ]
}) {
  static readonly layer = this.toLayer(({ id, done }) => saveDone(id, done))
}

const Message = UiSchema.TaggedEnum({
  Toggled: { id: Schema.String, done: Schema.Boolean },
  TypedFilter: { value: Schema.String }
})

export const TodoList = Html.component({
  name: "TodoList",
  model: Schema.Struct({ filter: Schema.String }),
  message: Message,
  queries: { todos: { query: ListTodos, args: () => ({}) } }
}).make({
  init: () => ({ filter: "" }),
  update: {
    // SetDone has no `success`, so the run is silent and sends no message back.
    Toggled: ($, { id, done }) => $.run(SetDone.make({ id, done })),
    TypedFilter: ($, { value }) => $.evolve({ filter: value })
  },
  view: (h, model) =>
    h.section(
      h.input.attr("aria-label", "Filter").value(model.filter)
        .on("input", ({ value }) => Message.TypedFilter({ value })),
      AsyncResult.match(h.queries.todos, {
        onInitial: () => h.p("Loading…"),
        onFailure: () => h.p("Couldn't load the todos."),
        onSuccess: ({ value: todos }) =>
          h.ul(
            todos
              .filter((todo) => todo.title.includes(model.filter))
              .map((todo) =>
                h.li.key(todo.id).children(
                  h.input.attr("type", "checkbox").checked(todo.done)
                    .on("change", () => Message.Toggled({ id: todo.id, done: !todo.done })),
                  todo.title
                )
              )
          )
      })
    )
})
```

`TodoList` requires `ListTodos | SetDone`. Attach their Layers at the point of use with `Component.provide(TodoList, [ListTodos.layer, SetDone.layer])`. The list merges Layers as siblings. If one needs another's output, compose them with `Layer.provide` or `Layer.provideMerge` first. An inner provide wins over an outer one. A fallible Layer needs an `onFailure` handler in the data-first form.

### Shared state and service lifetime

Use **props** for values a parent controls, **Model** for the child's own state, a **provider** for shared UI decisions and a **Layer** to build services. A Query owns a cached read. These choices have different reset rules:

| Form | Lifetime and behavior |
| --- | --- |
| `Component.provide(Shell, [Sidebar])` | Hosts a headless component with `shares`. It lives with the shell, even without readers. Providers start in list order after the host's `init`, before its reads bind. A provider can read earlier providers. |
| `{ provider: Session, props: (props) => ({ user: props.user }) }` in that list | Derive provider props. Changed props do **not** reset its Model. Hosted providers can't emit events; place one in the view with `onEmit` if it must. |
| `reads: { sidebar: Sidebar }` | Adds a `Component.Shared` requirement. `h.reads.sidebar` and `$.reads.sidebar` observe the nearest matching provider's projection. `$.send` requests a change via `shares.receives`; the current snapshot doesn't change mid-update. `{ provider: Sidebar, optional: true }` permits absence and yields `undefined`. |
| `Component.provide(Page, layer)` | Shares the Layer by identity within its environment. A props factory or `{ local: true }` builds per instance at mount. Changing props alone doesn't rebuild it. |
| `Component.provide(Page, { key, layer })` | When `key(props, model)` changes by `Equal.equals`, the host keeps its Model but replaces its services, restarts its providers, queries and Subscriptions, interrupts old Commands and remounts descendants. Commands issued in the switching flush use the new services. |

The mount supplies a cache by default. **Switching services leaves that cache intact.** If an account switch changes what the same arguments may return, include the account in the key of each query or install `Query.layer()` in the keyed selection. Server rendering uses the request's cache. [Run the two-account example](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account) to see why changing just the client can show the wrong ticket.

**A list of Layers supplies siblings.** If a Query Layer needs a client, putting both in one list won't connect them. Provide the client on an ancestor, or compose the Layers first. A keyed selection disables Layer sharing across instances of that component. A failed selection doesn't fall back to the old client. Handle a fallible build with `onFailure`; retrying requires a new key or a remount.

Other component controls:

- `Component.noop` / `Component.Noop`: the message that sends nothing, for Commands and mounts with nothing to report.
- `Component.child` / `Component.childMany`: children bound in `define`'s `children`, running whether or not the view places them; `h.children.<name>` places them.
- `Component.lazy`: a child loaded with a dynamic `import()`, with a fallback while it loads.
- `Component.sharedKey` separates a shared contract from its provider. `report` on a read supplies data to a provider with `shares.collects`; keep aggregation local to the subtree that needs it.
- `restore` controls history restoration. Set `restore: false` on a component for a transient Model or on an individual query binding for its result. This is separate from server hydration and persistence.

## View

`effect/ui/View` — experimental

A view is a value: a tree of element, text and child nodes. The core `h` has only `h.el(tag, ...children)` and `h.text`; a vocabulary such as `Html` adds named builders (`h.div`, `h.button`, `h.svg`).

Elements are chains: `h.el("form").on("submit", message).children(...)`, and `.children` can be called again to append. Arrays flatten, and `false`, `null` and `undefined` render nothing, so `cond && h.p("…")` works. Key list items with `.key(id)`, and key an element whose conditional sibling before it has the same tag.

Handlers take either a message or a function from the host's plain payload to a message (or `undefined` for none); a host never passes the DOM event. Reusable fragments are functions of `h`: type them with `View.Helper<Msg, Props>` for host-neutral code or `Html.H<Msg>` for HTML.

```ts
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import { UiSchema } from "effect/ui"
import { Schema } from "effect"

const Message = UiSchema.TaggedEnum({ Picked: { id: Schema.String } })

// A host-neutral fragment: works with any vocabulary that has `el`.
export const choices = (
  h: View.Helper<typeof Message.Type, {}>,
  items: ReadonlyArray<{ readonly id: string; readonly label: string }>
) =>
  h.el(
    "ul",
    items.map((item) =>
      h.el("li").key(item.id).children(
        h.el("button").on("click", Message.Picked({ id: item.id })).children(item.label)
      )
    )
  )
```

`View.Vocabulary`, `View.Elements` and the `ElementBuilder` types are what a host package implements to add its own element names.

## Command

`effect/ui/Command` — experimental

Commands are side effects as data. `update` and `init` return them through `$.run`; the runtime runs each one in the instance's own Scope and sends its result back as a message, so `update` stays pure and a `Story` test can assert on what was issued without running anything. A run ends when its instance unmounts.

Two constructors, both taking a name and `args` (a field record or `Schema.Struct`, none by default):

- `Command.make(name, { args }, body)` for work that needs only the framework services, such as a clipboard write. Issue it with `CopyLink.make({ url })`. The body can't fail; turn errors into messages with `Effect.match`.
- `Command.Service<Self>()(key, { args, success, error, mode, group, invalidates, optimistic, writes })` for work that reaches other services. Attach the implementation with `toLayer` (a function, or an Effect that builds one), so the component requires only the Command; tests fake it with another `toLayer`. Issue it with `SaveTodo.make(args)`.

A body that returns the component's own message is the common case. For a Command that can't know its caller's messages, such as a library's or `Router.push`, adapt it with `Command.map`, `Command.match({ onSuccess, onFailure })`, `Command.as(message)` or `Command.asNoop`. A Command left with a typed error is `Unmatched`, and `$.run` rejects it at compile time. A `Command.Service` that omits `success` (or uses `Component.Noop`) is silent.

Runs compete only within one **issuing instance, Command name and group key**. `group: ["id"]` separates rows. `mode: "concurrent"` runs all calls (the default), `"switch"` interrupts earlier runs and waits for cleanup before starting the replacement, and `"queue"` starts the next body after earlier bodies exit. There is no ignore-while-running mode. Use `h.isRunning(SaveTodo, group?)` for disabled controls and an explicit pending state if `update` must reject duplicate messages. Unmounting interrupts running work and drops queued work, so issue a delete from the list if its optimistic patch removes the row.

### What a mutation changes

- `optimistic` applies query `patch` or `patchAll` projections at issue. Watchers see the overlay; `get` reads server values. A patch also targets the entry for invalidation.
- `invalidates` targets whole queries, individual entries or tags. A **started** run invalidates on exit, including typed failure, interruption and defects. A queued run stopped before starting does not. `writes` stores authoritative values on success with the query's `set`.
- `Command.afterRefetch(budget)` delays an Effect-based service Command's **success message**. It waits for entries watched at invalidation, excluding fresh `writes` and open streams the run only patched. A failed refetch counts as settled. The budget limits the wait, not the refetch. A typed Command failure skips its own refetch wait. [Run the conflict and readback test](../deep-dives/effect-ui-shared-state-and-remote-data#save-the-revision-you-edited).

`h.isRunning` stays true during that wait. In `queue` mode the next body can already be running while the first message waits. Messages arrive in issue order, so even a failure can wait behind an earlier success. If the issuer unmounts during the wait, its message is dropped.

An immediately runnable Command starts when `update` is applied, still inside the DOM event's listener. Put work that needs user activation, such as a clipboard write, before the body's first wait. Don't rely on that activation for queued work or while a Layer is still building.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema } from "effect"
import { Command, Component, Router, Route, UiSchema } from "effect/ui"

const Message = UiSchema.TaggedEnum({ Copied: {}, FailedCopy: {}, ClickedHome: {} })

// Framework-only work: no service, no typed error left.
export const CopyLink = Command.make(
  "CopyLink",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(url)).pipe(
      Effect.match({ onSuccess: () => Message.Copied(), onFailure: () => Message.FailedCopy() })
    )
)

const AppRoute = Route.union({ Home: Route.make("/"), NotFound: Route.make("/*") })
const Navigation = Router.navigable(AppRoute)

export const Toolbar = Component.define({
  name: "Toolbar",
  model: Schema.Struct({ copied: Schema.Boolean }),
  message: Message
}).make({
  init: () => ({ copied: false }),
  update: {
    Copied: ($) => $.evolve({ copied: true }),
    FailedCopy: ($) => $.evolve({ copied: false }),
    // A library Command: its result is not our message, so drop it.
    ClickedHome: ($) => $.run(Navigation.Home.push().pipe(Command.asNoop))
  },
  view: (h, model) =>
    h.el(
      "div",
      h.el("button").on("click", Message.ClickedHome()).children("Home"),
      model.copied ? "Copied" : ""
    )
})
```

`Toolbar` requires `Router.Push`, supplied by the Router Layer. Also see `Command.interrupt`, `Command.skipOnRestore` and `Command.withParentSpan`.

## Query

`effect/ui/Query` — experimental

A `Query.Service` names a read. Declare `success` and `staleTime`; `args` defaults to an empty struct and `error` to `Schema.Never`. Attach the fetcher with `toLayer`. The cache shares one entry and in-flight read per name and encoded arguments. Normalize defaults first: `{ id }` and `{ id, page: 1 }` can otherwise cause two calls to the same endpoint.

| Setting | Controls |
| --- | --- |
| `staleTime` | When an answer needs rechecking. Zero means always stale, `"Infinity"` never stale by age. Expiry alone doesn't poll. A first watcher, `get`, `prefetch`, or a return to visibility or connectivity for watched entries can trigger a refetch. |
| `idleTimeToLive` | How long to retain an unused entry (cache default: five minutes). An unwatched stream can remain open for that period. |
| `refetchInterval` | Poll while watched. Put retries inside the fetcher. |
| `tags` or `reactivityKeys` | Select related entries for Command invalidation with `Query.Tag`, or listen to matching Reactivity publications when the service is present. Avoid doing both for one change. |
| `persist` | Opt successes into [local persistence](#querypersistence) when the Layer is installed. |

Bind a read with `queries: { user: { query: GetUser, args: ({ props }) => ({ id: props.id }) } }`. Return `undefined` from `args` to disable it (`Initial`, not waiting). `queryMany` accepts several arguments and gives ordered `{ args, result }` pairs. `onChange` can turn a result into a message; return `undefined` to skip dispatch. Read the result directly in `h.queries` or `$.queries` rather than mirroring it in the Model.

On an argument change a single binding can retain its last success with `waiting: true`, **even during debounce, before a request starts**. Set `dropPrevious: true` for a detail view where showing the last person's record would mislead. Debounce delays changed arguments that need a fetch, not the initial mount or a fresh cache hit. An obsolete fetch can be interrupted on an argument change unless another consumer needs it. Merely unmounting a reader can leave a fetch running to fill the cache. See [AsyncResult](reactivity-atom#asyncresult) for reading stale values after a failure.

Plain Effect code uses the same queries with `Query.layer()`:

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Layer, Schema } from "effect"
import { Query } from "effect/ui"

class GetUser extends Query.Service<GetUser>()("users/GetUser", {
  args: { id: Schema.String },
  success: Schema.Struct({ id: Schema.String, name: Schema.String }),
  staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(({ id }) => Effect.succeed({ id, name: `User ${id}` }))
}

export const program = Effect.gen(function*() {
  // No watcher: invalidate marks this entry stale. Peek does not refresh it.
  const user = yield* GetUser.get({ id: "1" })
  yield* GetUser.invalidate({ id: "1" })
  const result = yield* GetUser.peek({ id: "1" }) // AsyncResult, no fetch
  return { user, result }
}).pipe(Effect.provide(Layer.merge(GetUser.layer, Query.layer())))
```

`get` waits for a fresh server value or propagates failure. `peek` inspects without fetching, `prefetch` starts work without waiting, and `changes` streams results. Use `GetUser.invalidate()` for every argument or `GetUser.invalidate(args)` for one. Watched entries refetch; `invalidate` doesn't wait for the result. `Query.Args<Q>`, `Query.Success<Q>`, `Query.Error<Q>` and `Query.Result<Q>` name the corresponding types.

`Query.InfiniteService` keeps pages and loads the next with `$.loadMore`. `Query.StreamService` follows a Stream instead of fetching. Run `Query.reconnecting` from `Stream.tapError` before `Stream.retry` to keep the last value visible with `waiting: true` during reconnection. For any of these three services, `server: false` defers the read to the client. Use `TestClock` for time-based behavior and `Query.Problems` for reports such as duplicate query names.

## QueryPersistence

`effect/ui/QueryPersistence` — experimental

`QueryPersistence.layerKvs({ prefix, maxAge, version })` saves successes of `persist: true` queries to a `KeyValueStore`. At startup it loads saved entries before mount. Server hydration wins for entries it supplies. The others can restore after adoption. A version mismatch, expired value or decode failure means a cache miss.

Restored entries start stale. Failures and optimistic patches are not saved, queries with `Schema.Redacted` in their Schemas are never saved, and signed-out users' entries are not cleared automatically, so put the user id in `prefix`. Writes batch for one second while visible and flush when the app is hidden or the Scope closes. Without the Layer, `persist: true` does nothing. A save that fails to encode or write is reported as a `SaveFailed` problem on `Query.Problems`; the cache and the store keep what they held.

## UiHttpApi

`effect/ui/UiHttpApi` — experimental

Derives a Query or a Command from an [`HttpApi`](../interfaces/http-api) endpoint, so its args, success and error Schemas are the endpoint's. `UiHttpApi.QueryService<Self>()(key, { api, client, group, endpoint, staleTime })` and `UiHttpApi.CommandService<Self>()(key, { api, client, group, endpoint, invalidates })` take the options of `Query.Service` and `Command.Service` minus the Schemas (and, for queries, `server`), plus optional `args` / `request` to reshape the arguments; `client` is a service holding `HttpApiClient.ForApi<typeof Api>`, and the generated `layer` calls it. By default the args are the endpoint's request object (`{ params, query, payload, headers }`).

Only declared request fields appear in the default arguments. Custom `args` require a `request` mapper; supply both for multipart or streaming payloads. Use `runGroup` for Command grouping and `clientError` to cover middleware client errors. Keep private headers out of query arguments: the encoded key can reach the page.

Transport and decode failures reach the query or Command as [`HttpApiClientError`](../interfaces/http-api#httpapiclienterror), which serializes without URLs, headers or bodies. Declared endpoint and middleware errors pass through unchanged, so their Schemas must be safe to show in the page as well.

## UiRpc

`effect/ui/UiRpc` — experimental

Derive a read, stream or write from an [RPC contract](../interfaces/rpc) with `UiRpc.QueryService`, `UiRpc.StreamService` or `UiRpc.CommandService`. Pass `{ group, client, tag }` and the cache or Command options. `client` identifies a service holding the object or flat client. Provide the generated `.layer` at the reader, the client above it. [Run a query through an in-process RPC client](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account).

Pass struct or class payload fields directly, `{}` for void, and `{ payload: value }` for other payloads. Supply `request` with custom `args`, `clientError` for middleware client errors, and `runGroup` for Command grouping. `UiRpc.schemas` and `UiRpc.wrap` / `wrapStream` support a hand-written service. The wrappers convert `RpcClientError` to `UiRpcError` with only a kind, optional HTTP status and optional socket close code. Domain and middleware failures pass through unchanged.

## Subscription

`effect/ui/Subscription` — experimental

Subscriptions are keyed Streams an instance runs while it asks for them.

`subscriptions: ({ model, props }) => [...]` is re-run on mount, after each `update` and on a props change; the result is diffed by key, a key that disappears has its Scope closed, and a new key starts in a child Scope. Each element the Stream emits is dispatched as a message. `false` entries are skipped, so `model.running && Subscription.make(...)` turns a subscription on and off.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"

const Message = UiSchema.TaggedEnum({ Ticked: {}, Received: { text: Schema.String } })
declare const roomMessages: (roomId: string) => Stream.Stream<string>

export const subscriptions = ({ model, props }: {
  readonly model: { readonly running: boolean }
  readonly props: { readonly roomId: string }
}) => [
  model.running && Subscription.make("tick", Stream.tick("1 second").pipe(Stream.as(Message.Ticked()))),
  // The third argument restarts the Stream whenever `roomId` changes.
  Subscription.make("room", props.roomId, (roomId) =>
    roomMessages(roomId).pipe(Stream.map((text) => Message.Received({ text }))))
]
```

Rule of thumb: if the lifetime is an event (one upload, one request), use a Command; if you can say "while …", use a Subscription. Its source should be a service or the clock, so tests can drive it. `Subscription.direct` gives low-level control for host packages. HTML document, window, media-query, visibility and connectivity sources are in `HtmlSubscription`.

## Mount

`effect/ui/Mount` — experimental

A mount is the work an element starts with its host node, such as drawing on a canvas, measuring a box, or embedding a third-party widget.

`Mount.make(name, { args }, body)` returns a factory; the view calls it with args and passes the result to the element's `onMount`. The runtime runs the body once the element is committed, in a Scope that closes when the element goes, and gives it the host node, the args, and a Stream of the args that starts with the latest and follows later changes. Map the body's result to a message with `Mount.map`, or end with `Component.noop`. `Mount.makeStream` is for a widget that reports as it goes: its body is a Stream of results.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema, Stream } from "effect"
import { Component, Mount } from "effect/ui"
import { Html } from "effect/ui/html"

declare const draw: (canvas: HTMLCanvasElement, points: ReadonlyArray<number>) => void

const DrawChart = Mount.make(
  "DrawChart",
  { args: { points: Schema.Array(Schema.Number) } },
  (canvas: HTMLCanvasElement, _args, changes) =>
    // `changes` starts with the current args and follows every re-render.
    Stream.runForEach(changes, ({ points }) => Effect.sync(() => draw(canvas, points))).pipe(
      Effect.as(Component.noop)
    )
)

export const Chart = Html.component({
  name: "Chart",
  props: Schema.Struct({ points: Schema.Array(Schema.Number) }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.canvas.onMount(DrawChart({ points: h.props.points }))
})
```

`TestHost` never runs a mount body; it records it, and a `Play` test sends what the body would have with `play.mounted`.

## Route

`effect/ui/Route` — experimental

`Route.make(template, { params, search })` declares one route; `Route.union({ ... }, ...redirects)` makes a `Schema.TaggedUnion` of them with a parser and printer that agree.

Params and search decode through their Schemas from strings, so `{ id: Schema.Number }` works directly. A literal segment beats a param and a param beats a trailing `*` rest, whatever the declaration order; a path param that fails to decode falls through to the next route. Optional search fields that fail to decode are dropped (the Router rewrites the URL), and a required one that fails makes the URL resolve to the `"/*"` catch-all. `Route.redirect(template, to)` takes part in matching, so the server and client agree.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Option, Schema } from "effect"
import { Route } from "effect/ui"

export const AppRoute = Route.union(
  {
    Home: Route.make("/"),
    Person: Route.make("/people/:id", {
      params: { id: Schema.Number },
      search: { tab: Schema.optional(Schema.String) }
    }),
    NotFound: Route.make("/*")
  },
  Route.redirect("/old/:id", (params) => ({ _tag: "Person", params: { id: Number(params.id) }, search: {} }))
)

export type AppRoute = typeof AppRoute.Type

export const person = Option.getOrThrow(AppRoute.parse("/people/1?tab=posts")) // _tag "Person"
export const href = AppRoute.Person.href({ params: { id: 2 } }) // "/people/2"
export const title = (route: AppRoute) =>
  AppRoute.match(route, {
    Home: () => "Home",
    Person: ({ params }) => `Person ${params.id}`,
    NotFound: () => "Not found"
  })
```

Other key APIs on a union: `print`, `printPath` (the page key), `match`, `subset([...])`, `resolve`, `setBase` (a base path such as `"/docs/"`, or `"#"` for hash routing), and one constructor per route (`AppRoute.Person({ params })`).

## Router

`effect/ui/Router` — experimental

The Router is a host service holding the current URL as a route value, plus the navigation Commands `Push`, `Replace`, `PatchSearch`, `Back`, `Forward`, `Load` and `Retry`.

Its Layers are `Router.memory({ routes, url })` for tests, `Router.static` for server rendering, `Router.make({ routes, history })` with `Router.memoryHistory`, and `BrowserRouter.layer({ routes })` / `BrowserRouter.layerHash` in `effect/ui/html`. A component that navigates has these Commands in its requirements, so a missing Router is a compile error at mount.

The root's Model holds the route. Mount it with `Router.props(AppRoute)`, which reads `{ route }` from the Router, and follow later changes with `Router.subscription(AppRoute, model, toMessage)`. Choose the page with the union's exhaustive `match`, keyed by `AppRoute.printPath(route)` so a new path mounts a fresh page while a search-only change updates it in place. Links are plain anchors with a printed href; `BrowserRouter` intercepts clicks on hrefs its routes parse.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Layer, Schema } from "effect"
import { Route, Router, UiSchema } from "effect/ui"
import { BrowserHost, BrowserRouter, Html } from "effect/ui/html"

const AppRoute = Route.union({
  Home: Route.make("/"),
  Person: Route.make("/people/:id", { params: { id: Schema.Number } }),
  NotFound: Route.make("/*")
})

const Message = UiSchema.TaggedEnum({ ChangedRoute: { route: AppRoute } })

const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: AppRoute,
  message: Message
}).make({
  init: ($) => $.props.route,
  update: (_, message) => message.route,
  subscriptions: ({ model }) => [Router.subscription(AppRoute, model, (route) => Message.ChangedRoute({ route }))],
  view: (h, route) =>
    h.div(
      h.nav(h.a.attr("href", AppRoute.Person.href({ params: { id: 1 } })).children("Ada")),
      AppRoute.match(route, {
        Home: () => h.h1("Home"),
        Person: ({ params }) => h.h1(`Person ${params.id}`),
        NotFound: () => h.h1("Not found")
      })
    )
})

// Browser entry: the mount Layer, the Router beneath it, launched for the page's lifetime.
BrowserHost.mount(App, Router.props(AppRoute), document.getElementById("app")!).pipe(
  Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
  Layer.launch,
  Effect.runFork
)
```

View state such as a search box or page number can live in the search params alone: the page takes its route as props, reads `h.props.route.search`, and writes it with `Router.patchSearch` (a quiet navigation that neither scrolls nor announces). Other key APIs: `Router.navigable(routes)` (typed `push`/`replace` per route), `Router.blocked` (hold navigation while a form is dirty), `Router.unsettled` (a Subscription that delays scroll, focus and the announcement until the page is ready), `Router.prefetch` with `Router.page` (warm a page's queries when a link is hovered, focused or touched), `Router.awaitPrefetch` (a Command that waits for the destination's declared queries and lazy pages, returning `"ready"` or `"timedOut"`; pair it with `Router.unsettled` to keep the current page up while they load), and `Router.currentRoute`. After a navigation settles, `BrowserRouter` scrolls, announces the page in a live region and moves focus.

## RouterStack

`effect/ui/RouterStack` — experimental

A screen stack on the Router for terminal and native apps: each history entry is a screen, and earlier screens stay mounted (Model, scroll, focus, Commands in flight) under the current one, so Back shows a screen as it was left.

The root's Model is a `RouterStack.Stack(routes)`, mounted with `RouterStack.props(routes)`; `RouterStack.subscription` reports each `Navigation` and `RouterStack.follow` applies it; `RouterStack.Screens(h, { entries, screen })` draws every entry and passes `covered` so the caller can hide all but the top. `RouterStack.layer({ routes, url })` provides the Router with history restore turned off. A covered screen sets no head entries.

## Renderer

`effect/ui/Renderer` — experimental

The renderer mounts a component tree on a `Host` and keeps it in step with each Model.

The runtime renders dirty instances in one flush, parents first. The parent's diff stops at child components: unchanged props can spare a child another render. The child can still render independently when its own Model, shared reads or query results change.

Use `BrowserHost.mount` to compose a **Layer** with the app's services. Use `BrowserHost.mountEffect` inside a Scope when you need the **root handle** to send a message, read the Model or update props. `TestHost.mount` gives tests a root with additional observations. `Renderer.Host` is the interface for a new target. `Renderer.prerender` is the server pass behind `HtmlServer`, `Renderer.ref` declares element refs and `Renderer.slowPhases` reports slow render phases.

## Feature

`effect/ui/Feature` — experimental

A feature is a component a parent refers to by service instead of by value.

`class Todos extends Feature.Service<Todos>()("Todos", { props, events }) {}` holds the contract. `Todos.toLayer(TodoList)` captures the implementation's requirements where the Layer is built. A test can substitute `Todos.toLayer(FakeTodos)`. Call `Todos.render` with `h` and child options including a required `fallback` for `Initial` and `Failure`. Wire `onEmit` for the feature's events. The parent needs `Todos` and any services the fallback itself uses.

## Head

`effect/ui/Head` — experimental

The host-neutral document head. A component's `head` option returns entries from its Model, props and queries; `Head.title` and `Head.titleTemplate` are available on every host, and `HtmlHead` adds meta, link, JSON-LD and `<html>`/`<body>` attributes.

The runtime folds the placed tree's entries so a descendant overrides its ancestors, applies title templates outward (`"Ada · People · App"`), and reports siblings that set one slot to different values as a `Head.Conflict` on `Query.Problems` unless a `Head.reduce` above them settles it. `Head.merge` runs the fold directly.

## MessageLog

`effect/ui/MessageLog` — experimental

The development and test hook the runtime calls once per `update` and at every lifecycle step (mount, props change, Command start and end, Subscription start and stop, Layer build, query fetch).

It is off by default and costs nothing until provided: `MessageLog.memory({ size })` keeps a ring buffer, `MessageLog.socket(url)` streams entries to a DevTools process, and `MessageLog.fanout` sends to several sinks. Entries hold references; they are encoded through the component's Schemas into the versioned `Wire` format only when sent, and `Schema.Redacted` values become placeholders. Production observability belongs in Effect's tracer, logger and metrics instead.

## UiAtom

`effect/ui/UiAtom` — experimental

Shares an `Atom` from [`effect/reactivity`](../systems/reactivity-atom#atom) with components.

`UiAtom.share(atom, { name, schema })` returns a shared key a component lists in `reads`. The component re-renders when the atom changes. Issue `Count.refresh()` to refresh it or `Count.set(value)` to update a writable atom. Provide the same `AtomRegistry` as the rest of the app to share values. `UiAtom.family` lets each reader select its member of an `Atom.family`.

## UiSchema

`effect/ui/UiSchema` — experimental

`UiSchema.TaggedEnum({ Case: fields, ... })` takes the same input as `Schema.TaggedUnion` and attaches one constructor per case plus `is` and `match`.

The constructors skip validation, so a message built in a hot path costs no more than an object literal, while the value still decodes and encodes as a Schema (which the `MessageLog` Wire, DevTools dispatch and `Story.check` rely on). It is the usual way to write `message` and `events` Schemas; a component with no messages uses `Schema.Never`.

## UiStruct

`effect/ui/UiStruct` — experimental

`UiStruct.evolve(struct, { field: value | (old) => new })` changes some fields of a plain struct and keeps the rest, with the same rules as `$.evolve` in `update`; fields can't change type.

It is dual: `UiStruct.evolve<Coupon>({ status: "Idle" })` returns a function, handy inside a nested Model update.

## Validation

`effect/ui/Validation` — experimental

Form validation whose per-field state is derived, never stored.

`Validation.make(fields, { mode })` takes each field's control Schema (a string by default), a `required` message and rules (`Validation.Rule.email()`, or `[predicate, message]` pairs that can read other fields), and returns a `State` Schema to keep in the Model, recorders such as `init`, `change`, `blur`, `submit` and server-error setters, and `validate(state)`, which derives each field as `NotValidated`, `Validating`, `Valid` or `Invalid`. Because errors are recomputed, a rule like "passwords must match" always sees the current value. Fields may be `Schema.Redacted`.

## Virtualizer

`effect/ui/Virtualizer` — experimental

The host-free arithmetic of a virtual list: which items to render as the list scrolls, how much space to leave for the rest, and where a scroll request puts the viewport.

A list keeps a `Virtualizer.Model`, feeds it the scroll offsets and measured item sizes its host reports, and draws what `Virtualizer.plan` returns. Use `VirtualList` or `VirtualGrid` from `effect/ui/kit` for HTML and `VirtualList` from `@effect/ui-native/kit` for native. To restore a list, save `first` and `firstOffset` from `Scrolled`. The offset tells you how far the viewport starts into the first visible item. Supply it as `offset` on an `Index` or `Key` scroll target when remounting. Code that builds `Scrolled` values or sends `ScrolledViewport` itself must supply `firstOffset` and `anchor` (or `null`).

## The HTML host (effect/ui/html)

`effect/ui/html` — experimental

`effect/ui/html` holds the HTML vocabulary and everything that touches a document:

| Module | Job |
| --- | --- |
| `Html` | `Html.component`, element builders (`h.div`, `h.input`, SVG builders), typed plain-data event payloads, controlled `value`/`checked`/`selected`/`open`, `Html.ref`, `Html.H<Msg>`, `Html.customElement`. `attr` checks ARIA roles and `aria-*` values at compile time, and every renderer strips `javascript:` and `vbscript:` URLs |
| `BrowserHost` | `mount` (a Layer), `mountEffect` (returns the root), `layer`, `instanceAt`. Delegates events at the document, shows `<dialog>` modals and popovers in the top layer, and handles drag and drop |
| `BrowserRouter` | `layer`, `layerHash`: `window.history` behind the Router, with link and GET-form interception, scroll restoration, route announcements and focus |
| `HtmlCommand` | `focus`, `blur`, `scrollIntoView`, `measure`, `select`, `requestSubmit`, `showPicker`, `waitForAnimations`, `waitForPaint`, each on an `Html.ref` after the render commits |
| `HtmlSubscription` | `onDocument`, `shortcuts`, `keySequences`, `onWindow`, `onCustomEvent`, `onAnimationFrame`, `onMediaQuery`, `onVisibility`, `onConnectivity` |
| `HtmlHead` | `meta`, `link`, `style` (deduplicated inline styles carrying the CSP nonce), `jsonLd`, `lang`, `dir`, `htmlClass`, `bodyClass`, `htmlData`, `bodyData`; importing it turns on document head sync |
| `HtmlServer`, `HtmlHydrate` | Server rendering and hydration ([below](#server-rendering-and-hydration)) |
| `Markdown`, `MarkdownParser` | Markdown documents as data (CommonMark without raw HTML, plus GFM tables, strikethrough, task lists and island directives) rendered with `Markdown.view`. Block islands are `::Name{...}`; inline islands in prose and table cells are `:Name[label]{...}` and are enabled with the `inlineIslands` option, and strict parsing rejects a block island inside prose. Nesting is capped at 100 levels |
| `HtmlMount` | Mounts that follow one element: `HtmlMount.OnScreen({ rootMargin })` reports whether the element is on screen, so a row can start a query or an animation only while visible |
| `Canvas`, `HtmlFiles`, `HtmlImages`, `HtmlKeyboard`, `HtmlScheduler` | Canvas drawing, file pickers and drops, image loading, a shortcut matcher, and the browser scheduler that Commands and Subscriptions run on |

Event handlers get plain payloads (`input` has `value`, `keydown` has `key` and modifiers, `submit` has the form's `fields`), never the DOM event. A form with a `submit` handler is always cancelled; `{ preventDefault: true }` cancels another event's default only when the handler returns a message. Propagation is never stopped: only the innermost element with a handler for an event receives it. The server renders attributes and controlled properties only, so set what the served HTML needs, such as `hidden` or `disabled`, with `attr`.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import { Schema } from "effect"

const Field = Html.ref("SearchField", "input")
const Message = UiSchema.TaggedEnum({ PressedSlash: {}, Typed: { value: Schema.String } })

export const Search = Html.component({
  name: "Search",
  model: Schema.Struct({ query: Schema.String }),
  message: Message
}).make({
  init: () => ({ query: "" }),
  update: {
    // The focus runs after the render this update causes has committed.
    PressedSlash: ($) => $.run(HtmlCommand.focus(Field, () => Component.noop)),
    Typed: ($, { value }) => $.evolve({ query: value })
  },
  subscriptions: () => [HtmlSubscription.shortcuts([{ key: "/", message: Message.PressedSlash() }])],
  view: (h, model) =>
    h.input.ref(Field).attr("type", "search").attr("aria-label", "Search").value(model.query)
      .on("input", ({ value }) => Message.Typed({ value }))
})
```

### Server rendering and hydration

`HtmlServer.renderToHtml(App, props, options)` builds Layers and fills a request-local query cache. A single `budget` (default 500 ms) limits **waiting** for Layers and reads, not time to render. A late fetch leaves loading UI and the client fetches the missing entry. No Command runs on the server. Ordinary Subscriptions and `onMount` work wait for the client. Inspect `failures` before choosing the HTTP response: a child can render a fallback after a view defect and the root `model` can be `undefined`.

**Treat hydration state as public.** It can include settled queries no view displays, their arguments and typed failures. Entries whose Schemas contain `Schema.Redacted` are omitted. Keep secrets in services, and check what the Model and HTML reveal too. `HtmlServer.serializeState` escapes script-sensitive characters, not sensitive data. Root props are opt-in (`includeProps: true`, `HtmlHydrate.decodeProps`).

`HtmlHydrate.hydrate(App, props, container, state)` is a Layer. Use the same component and props to adopt the nodes, Models and query entries. Use `hydrateEffect` for a root handle or `ssr` from `effect/ui/html/testing` to test adoption. Per-request entries hydrate fresh by default. For a CDN or build-time snapshot, set `static: true` (automatic for Vite prerenders). Watched successes revalidate on hydration unless `staleTime` is `"Infinity"`. Failed reads remain stale and retry on watch even with an infinite `staleTime`.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema } from "effect"
import { Head } from "effect/ui"
import { Html, HtmlHead, HtmlServer } from "effect/ui/html"

export const Page = Html.component({
  name: "Page",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [Head.title("Home"), HtmlHead.lang("en")],
  view: (h) => h.h1("Home")
})

export const render = Effect.gen(function*() {
  const { bodyAttributes, head, html, htmlAttributes, state } = yield* HtmlServer.renderToHtml(Page, {})
  return `<!doctype html>
<html ${htmlAttributes}>
  <head><meta charset="utf-8">${head}</head>
  <body ${bodyAttributes}>
    <div id="app">${html}</div>
    <script type="application/json" id="state">${HtmlServer.serializeState(state)}</script>
  </body>
</html>`
})
// Client: HtmlHydrate.hydrate(Page, {}, container, JSON.parse(stateScript.textContent!))
```

For a Content Security Policy, pass `nonce` to `renderToHtml` (or provide `HtmlServer.Nonce`); `renderToHtml` puts it on `HtmlHead.style` tags, and `HtmlServer.document` adds it to the hydration state script and fills the template's `noncePlaceholder` (`virtual:effect/ui/document` defaults it to Vite's `html.cspNonce`). Set `NODE_ENV=production` on both server and client: it turns off the development checks and hot-reload runtime, and the two sides must render the same views.

Separate entry points keep server code out of browser bundles; `effect/ui/html` re-exports none of them:

- `effect/ui/html/HtmlServerHttp`: `layerHttp` serves a routed app through `HttpRouter`, resolving each URL, answering 404s and redirects, and rendering with `Router.props(routes)`.
- `effect/ui/html/HtmlServerVite`: `plugin({ entry })` renders on the server in `vite dev` and prerenders the server entry's `prerender` paths in `vite build`, writing `<path>.html` and `404.html`; with `serverOutDir` it also emits a server bundle exporting `handler` and `dispose`. The entry renders with `document` from `virtual:effect/ui/document`; add `effect/ui/html/HtmlServerViteDocument` to `compilerOptions.types` for its types. For a non-root Vite `base`, pass `import.meta.env.BASE_URL` to `layerHttp` and `BrowserRouter.layer`. `effect` and any component library that imports `effect/ui` must be loaded the same way (both external or both bundled in `ssr.noExternal`), or the server loads two copies and the library's views fail.
- `effect/ui/html/MarkdownVite`: `markdown({ frontmatter, islands, inlineIslands })` compiles `.md` imports to encoded documents at build time, so no parser ships to the browser. `frontmatter` also takes ordered `{ files, schema }` rules, so blog posts and docs pages validate against different Schemas; the first rule that selects a file applies. Add `effect/ui/html/MarkdownContent` to `compilerOptions.types` for the `*.md` module types, then `Markdown.decodeDocument` and `Markdown.view` render them.

## Headless components (effect/ui/kit)

`effect/ui/kit` — experimental

The kit is a library of unstyled, accessible components: they own ids, ARIA, keyboard handling, focus, dismissal, data attributes and form fields, and the consumer draws every element.

Each is exported by its own name (`import { Dialog, Switch } from "effect/ui/kit"`), and helper modules (`Positioning`, `Dismissal`, `ListNavigation`, `Typeahead`, `Swipe`, `VirtualKeyboard`) are namespaces. The set covers Accordion, AlertDialog, Autocomplete, Avatar, Button, Calendar and RangeCalendar, Checkbox and CheckboxGroup, Collapsible, Combobox, ContextMenu, DateField, DatePicker, TimeField, Dialog, Drawer, DirectionProvider, Field, Fieldset, FileDrop, Form, Input, Menu, Menubar, Meter, NavigationLinks, NavigationMenu, NumberField, OTPField, Popover, PreviewCard, Progress, RadioGroup, ScrollArea, Select, Separator, Slider, SortableList and SortableGroup (drag rows within and between lists by touch, pen, mouse or keyboard), Switch, Tabs, ToastProvider and Toaster, Toggle and ToggleGroup, Toolbar, Tooltip, and VirtualList and VirtualGrid.

The shape is the same everywhere: call the component with `h`, controlled `props`, `on…` handlers that return your messages, and a `view` that receives `parts`. Each part takes your builder and returns it with the behaviour applied, so you keep chaining. Stateless controls such as `Switch` are view functions that take no `key`; `Dialog`, `Menu`, `Select`, `ToastProvider` and the other stateful ones are headless child components that keep their own focus, highlight and transition state and report through `onEmit`. The consumer owns the value (`checked`, `open`, `value`) and stores what the events report, so a `Dialog` can refuse a close.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Switch } from "effect/ui/kit"

const Message = UiSchema.TaggedEnum({ ToggledNotify: { checked: Schema.Boolean } })

export const Settings = Html.component({
  name: "Settings",
  model: Schema.Struct({ notify: Schema.Boolean }),
  message: Message
}).make({
  init: () => ({ notify: false }),
  update: { ToggledNotify: ($, { checked }) => $.evolve({ notify: checked }) },
  view: (h, model) =>
    Switch(h, {
      props: { checked: model.notify, name: "notify" },
      onToggle: ({ checked }) => Message.ToggledNotify({ checked }),
      view: (parts) =>
        h.label.class("setting").children(
          // `root` adds role="switch", aria-checked, data-checked or data-unchecked,
          // and, while checked, a hidden <input name="notify" value="on"> for forms.
          parts.root(h.button.class("switch")).children(parts.thumb(h.span.class("thumb"))),
          "Notifications"
        )
    })
})
```

Style through the data attributes each part sets (`data-checked`, `data-open`, `data-starting-style`, `data-ending-style`, …); popups wait for their exit transitions before they close. Each module's documentation lists its anatomy, data attributes and keyboard behaviour.

For reordering, choose `SortableList` for one list or `SortableGroup` for several rendered together. Both include keyboard moves, focus handling and announcements. `Sortable.TrackDrag` can span lists in separate components but handles pointer input only. Apply the move to the Model on `Dropped`.

## Testing components

`effect/ui/testing` — experimental

Choose the smallest test that runs the part you could get wrong. [Compare Story, Scene and Play on one preference](../deep-dives/effect-ui-shared-state-and-remote-data#share-a-preference-without-a-global-variable).

| Kind | Drives | Runs | Use for |
| --- | --- | --- | --- |
| `Story` | `update`, with `send` | nothing: Commands stay pending until the test resolves them | Every branch of `update`; `Story.check` generates messages and shrinks failures |
| `Scene` | the rendered view, through its handlers (`click`, `fire`, `childEmit`) | nothing: no runtime, no Layers, no host | What a user can actually reach through the view |
| `Play` | the view on `TestHost`, as a user | real children, Commands, Subscriptions and Layers | How components work together (`X.play.test.ts`) |
| `TestHost` | `mount`, `settle`, `setVisible`, `setOnline` | the full runtime on a plain-object host | Assertions between settles: `root.frames()`, `root.log()`, `root.fetches()` |

Stories and scenes distinguish **asserting** from **settling**. `expectExact` checks pending work. It doesn't complete it. Resolve or fail the Command before another message, or use `keepPending` to test overlap. Switch, queue and stream Commands already allow further messages. Acknowledge outputs with `emitted`, `sent` or `expectIgnored` before acting again. The scoped `make` checks unfinished work and outstanding outputs at close, including pending Commands that didn't block a step. `start` skips the end check.

`Locator` finds nodes in rendered trees (`text`, `tag`, `attr`, `testId`, `inside`, `and`, `not`). `Case.make` writes component states as data that run in a `Play` and in the DevTools workbench. `TestQuery.layer()` provides a cache with fetch records for plain Effect code.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, UiSchema } from "effect/ui"
import { Locator, Play, Story, TestHost } from "effect/ui/testing"
import { Effect, Schema } from "effect"

const Message = UiSchema.TaggedEnum({ ClickedSave: {}, CompletedSave: {} })

class Save extends Command.Service<Save>()("todos/Save", { args: { id: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(() => Effect.succeed(Message.CompletedSave()))
}

const TodoItem = Component.define({
  name: "TodoItem",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ saved: Schema.Boolean }),
  message: Message
}).make({
  init: () => ({ saved: false }),
  update: {
    ClickedSave: ($) => $.run(Save.make({ id: $.props.id })),
    CompletedSave: ($) => $.evolve({ saved: true })
  },
  view: (h, model) =>
    h.el("button").on("click", Message.ClickedSave()).children(model.saved ? "saved" : "save")
})

// Story: pure. The Command is data until the test resolves it.
export const story = Effect.gen(function*() {
  const s = yield* Story.make(TodoItem, { id: "t1" })
  s.send(Message.ClickedSave())
    .expectExact(Save.make({ id: "t1" }))
    .resolve(Save, Message.CompletedSave())
  return s.model.saved // true
}).pipe(Effect.scoped)

// Play: the real Command implementation runs on TestHost.
export const play = Effect.gen(function*() {
  const p = yield* Play.make(Component.provide(TodoItem, Save.layer), { id: "t1" })
  yield* p.click("save")
  yield* p.expect(Locator.tag("button")).toHaveText("saved")
}).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
```

`effect/ui/html/testing` adds the HTML versions: `HtmlScene` and `HtmlPlay` (clicks that fire the browser's event sequence and defaults, typed against `Html`'s payloads), `HtmlLocator`, `TestHtmlHost` (focus tracking for `HtmlCommand`), `TestGlobalEvents`, `TestAnimationFrames`, `TestMediaQueries`, `TestFiles`, `TestImages`, `BrowserCase` (mount a `Case` in a real browser), and `ssr`, which renders on the server, hydrates in a fresh document, and fails with `SsrError` when an instance didn't adopt its Model, a node was rebuilt, the head differs, or the client refetched a shipped entry.

## DevTools and other hosts

| Package | Stability | What it adds |
| --- | --- | --- |
| `@effect/ui-devtools` | experimental | An in-page inspector overlay (timeline, instance tree, causal chains, Model diffs, Pick, time travel), a local MCP server for agents, and WebMCP tools |
| `@effect/ui-native` | experimental | `Native.component`, a Fabric host that renders React Native views without React, `NativeApp`, `NativeRouter` (Android Back, deep links), `NativeHttpClient`, a native kit, and Metro and Vitest configuration |
| `@effect/ui-opentui` | experimental | `OpenTui.component`, the `OpenTuiHost` terminal host, `OpenTuiSubscription`, `OpenTuiCommand`, and FFI-free test harnesses; runs on Bun, or Node with `--experimental-ffi` |

`@effect/ui-devtools` reads the [`MessageLog`](#messagelog). In a Vite app, `DevToolsVite.plugin()` from `@effect/ui-devtools/node` mounts the overlay during `vite dev` only and starts the MCP server at `http://127.0.0.1:4774/mcp` (loopback only, no token; `dispatch: true` lets agents send messages).

Without Vite, provide `DevTools.layer(...)` beneath the mount in a development-only entry. Terminal and native apps send their log with `DevToolsHeadless.layer()` from `@effect/ui-devtools/DevToolsHeadless` to the `effect-ui-devtools` CLI. `exclude` hides rows but not data; use `Schema.Redacted` for secrets.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { DevTools } from "@effect/ui-devtools"
import { Effect, Layer, Schema } from "effect"
import { BrowserHost, Html } from "effect/ui/html"

const App = Html.component({
  name: "App",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.h1("Hello")
})

// main.dev.ts: the overlay lives as long as the mount Layer.
BrowserHost.mount(App, {}, document.getElementById("app")!).pipe(
  Layer.provide(DevTools.layer({ position: "BottomRight", exclude: ["Ticked"] })),
  Layer.launch,
  Effect.runFork
)
```

Share the state machine, service contracts, queries and route definitions across hosts. A DOM event, a Fabric view and a terminal keypress need different views and host tests.

For **React Native**, register with `NativeApp.register(NativeApp.mount(App, props))`. Use `NativeMetro.withEffectUi` and `NativeVitest.plugin` from `@effect/ui-native/node` for build and test configuration. `@effect/ui-native/assets` supplies types for image imports. For HTTP streaming use `NativeHttpClient.layer`; `import "@effect/ui-native/networking"` installs globals such as `fetch` and `WebSocket` but doesn't add a response body stream to React Native's `fetch`. `TestDevice` from `@effect/ui-native/testing` lets a Play answer an alert without a phone.

For **terminals**, launch with `OpenTuiHost.run(App, props)`. To test interactions without loading the native renderer, import `OpenTuiPlay` as a namespace from `@effect/ui-opentui/testing/OpenTuiPlay`. The `@effect/ui-opentui/testing` barrel also loads `OpenTuiTest`. Use `OpenTuiTest.mount` to check the actual character frames on a runtime with FFI enabled.
