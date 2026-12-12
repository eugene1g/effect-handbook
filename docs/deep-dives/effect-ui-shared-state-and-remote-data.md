# Effect UI: Shared State and Remote Data

Two people open the same ticket. One changes the title while the other is typing. What should the editor show when a background refresh brings in the new title? Which revision should it send when the second person clicks Save?

The screen needs two answers: the latest title the server has reported and the draft the user started editing. Keeping one copy of each, with a clear owner, solves more than the conflict. It also tells you what should survive a refresh, navigation, or a change of account.

We'll build a ticket desk in three experiments. [Share a display preference](#share-a-preference-without-a-global-variable), [read one ticket twice](#two-readers-one-rpc-per-account), then [edit it while another writer commits](#save-the-revision-you-edited). Each TypeScript block is a **separate, complete file**. Use the [handbook setup](../foundations/getting-started), pin `npm install --save-exact effect@4.2.1`, enable `strict` and `exactOptionalPropertyTypes`, and run each file with `node desk.ts` in a Node 26 ESM project. The tests run the actual `effect/ui` runtime on a test host. They need neither a browser nor a server. The UI APIs are experimental, so check the installed patch before copying code.

## Start with the lifetime of each value

Ask two questions: who can change this, and what should make it disappear?

| Value on the ticket desk | Owner | What changes or resets it? |
| --- | --- | --- |
| Open ticket, committed search and sort | [Route](../systems/ui#route) | Following a link or using Back should reproduce the selection. |
| Whether the details pane is visible | Parent Model, passed down as a prop | The child can request a close with `$.emit`. The parent decides. |
| Draft title and starting revision | Editor Model | An edit, an accepted save, an explicit reload, or opening a different ticket. |
| Show ticket numbers everywhere | Shared provider | A message to the provider. Removing one reader should leave the preference alone. |
| Last answer for ticket 42 | Query cache | A read, invalidation and refetch, an authoritative write, or cache disposal. |
| Which account the client acts for | Service built by a Layer | Replace the client and cache together when the account changes. |
| Whether this draft is out of date | Derived in the view | Compare its starting revision with the latest known revision. No setter needed. |

Follow one click. The view's handler turns a host payload into a **message** such as `ClickedSave`. The runtime calls `update` with the current Model and that message. The handler can return a new Model, request work with `$.run`, report an event to a parent with `$.emit`, or send a message to a provider with `$.send`. Neither `update` nor `view` performs the write. A Command describes that work; the runtime runs it and can deliver its outcome as another message. A Query follows the data the screen asks for, even when no click happened.

## Share a preference without a global variable

The toolbar and heading both need the same preference. If both initialize `showIds: false`, which copy changes on a click? Instead give the preference one Model in a **headless component**. `shares.value` chooses what readers see; `receives` lists the messages they can send. The shell hosts the provider without having to render it or pass the value through each intermediate component.

<!-- effect-example id=ui-shared-preference check=run runtime=ui-shared-preference -->
```ts
// @effect-diagnostics experimentalApiUsage:off
import assert from "node:assert/strict"
import { Effect, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story, TestHost } from "effect/ui/testing"

const PreferenceMessage = UiSchema.TaggedEnum({ ToggledIds: {} })
const Preferences = Component.define({
  name: "Preferences",
  model: Schema.Struct({ showIds: Schema.Boolean }),
  message: PreferenceMessage,
  shares: { value: ({ model }) => model.showIds, receives: ["ToggledIds"] }
}).make({
  init: () => ({ showIds: false }),
  update: { ToggledIds: ($) => $.evolve({ showIds: !$.model.showIds }) }
})

const ToggleMessage = UiSchema.TaggedEnum({ ClickedNumbers: {} })
const Toggle = Html.component({
  name: "Toggle",
  model: Schema.Null,
  message: ToggleMessage,
  reads: { showIds: Preferences }
}).make({
  init: () => null,
  update: { ClickedNumbers: ($) => $.send(Preferences, PreferenceMessage.ToggledIds()) },
  view: (h) => h.button.attr("aria-pressed", `${h.reads.showIds}`)
    .on("click", ToggleMessage.ClickedNumbers()).children("Ticket numbers")
})

const Heading = Html.component({
  name: "Heading",
  model: Schema.Null,
  message: Schema.Never,
  reads: { showIds: Preferences }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.h1(h.reads.showIds ? "#42 Printer" : "Printer")
})

const Shell = Html.component({ name: "Shell", model: Schema.Null, message: Schema.Never }).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.main(Toggle(h, {}), Heading(h, {}))
})
const Desk = Component.provide(Shell, [Preferences])

const button = HtmlLocator.role("button", { name: "Ticket numbers" })
const test = Effect.gen(function*() {
  const story = yield* Story.make(Preferences, {})
  story.send(PreferenceMessage.ToggledIds())
  assert.equal(story.model.showIds, true)

  const scene = yield* HtmlScene.make(Toggle, {})
  scene.shared(Preferences, false)
    .expect(button).toHaveAttribute("aria-pressed", "false")
    .click(button).sent(Preferences, PreferenceMessage.ToggledIds())

  const play = yield* HtmlPlay.make(Desk, {})
  yield* play.expect(Locator.tag("h1")).toHaveText("Printer")
  yield* play.click(button)
  yield* play.expect(button).toHaveAttribute("aria-pressed", "true")
  yield* play.expect(Locator.tag("h1")).toHaveText("#42 Printer")
})
await Effect.runPromise(test.pipe(Effect.scoped, Effect.provide(TestHost.layer())))
console.log("one click changed both readers")
```

These three tests answer different questions:

- The **Story** asks whether the provider changes its Model. It has no toolbar.
- The **Scene** asks what a click sends given a specific snapshot. It has no provider running. `sent` acknowledges the outgoing message, so expecting the button to toggle itself here would test the wrong component.
- The **Play** mounts the tree. Only this test would catch a second provider accidentally separating the heading from the toolbar.

Remove `[Preferences]` and try mounting `Shell` directly. The unfulfilled requirement is `Component.Shared<"Preferences">`. Follow it up the tree to the closest ancestor that should outlive **both** readers. Host the provider there. A provider closer to a reader wins for both reads and sends. Removing every reader leaves a hosted provider alive until its host goes away. `$.send` asks it to handle a message; `$.reads` in the sending update is still the original snapshot.

If another part of the program already owns the value in an [Atom](../systems/reactivity-atom#atom), bridge it with [`UiAtom.share`](../systems/ui#uiatom) and give both sides the **same registry**. A Layer alone can share a client, but mutating a field on the client won't notify a view. Likewise, a provider isn't persistent storage: after a fresh mount, a saved preference needs a source to read it from.

## Two readers, one RPC per account

The tab caption and the page heading each ask for ticket 42. We could load it in their common parent and pass it down. But the parent doesn't need to know which fields either reader displays. Let both readers declare the same Query. The cache identifies an entry by **query name and encoded arguments within that cache**. It shares an in-flight read as well as the settled answer.

Now switch accounts without changing the ticket number. Predict the handler calls. Would replacing the client alone make a warm entry miss?

<!-- effect-example id=ui-rpc-account-cache check=run runtime=ui-rpc-account-cache -->
```ts
// @effect-diagnostics experimentalApiUsage:off
import assert from "node:assert/strict"
import { Context, Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc"
import { Component, Query, UiRpc, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlPlay } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"

const Api = RpcGroup.make(Rpc.make("TicketTitle", {
  payload: { id: Schema.Int }, success: Schema.String
}))
class Client extends Context.Service<Client, RpcClient.FromGroup<typeof Api>>()("desk/Client") {}
class Title extends UiRpc.QueryService<Title>()("desk/Title", {
  group: Api, client: Client, tag: "TicketTitle", staleTime: "Infinity"
}) {}

const reads: Array<string> = []
const session = (account: string) => Layer.effect(Client, RpcTest.makeClient(Api)).pipe(
  Layer.provide(Api.toLayer({
    TicketTitle: ({ id }) => Effect.sync(() => {
      reads.push(`${account}:${id}`)
      return account === "North" ? "Printer" : "Projector"
    })
  }))
)

const Caption = Html.component({
  name: "Caption",
  props: Schema.Struct({ id: Schema.Int }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { title: { query: Title, args: ({ props }) => ({ id: props.id }), dropPrevious: true } }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.span(AsyncResult.match(h.queries.title, {
    onInitial: () => "Loading",
    onFailure: () => "Unavailable",
    onSuccess: ({ value }) => value
  }))
}).pipe(Component.provide(Title.layer))

const Message = UiSchema.TaggedEnum({ ClickedSouth: {} })
const Switcher = Html.component({
  name: "Switcher",
  model: Schema.Struct({ account: Schema.String }),
  message: Message
}).make({
  init: () => ({ account: "North" }),
  update: { ClickedSouth: ($) => $.evolve({ account: "South" }) },
  view: (h) => h.main(
    h.button.on("click", Message.ClickedSouth()).children("South"),
    h.nav(Caption(h, { key: "tab", props: { id: 42 } })),
    h.h1(Caption(h, { key: "heading", props: { id: 42 } }))
  )
})
const Desk = Component.provide(Switcher, {
  key: (_, model) => model.account,
  layer: (account) => Layer.merge(session(account), Query.layer())
})

const test = Effect.gen(function*() {
  const play = yield* HtmlPlay.make(Desk, {})
  yield* play.expect(Locator.tag("nav")).toHaveText("Printer")
  yield* play.expect(Locator.tag("h1")).toHaveText("Printer")
  assert.deepEqual(reads, ["North:42"])
  yield* play.click("South")
  yield* play.expect(Locator.tag("nav")).toHaveText("Projector")
  yield* play.expect(Locator.tag("h1")).toHaveText("Projector")
  assert.deepEqual(reads, ["North:42", "South:42"])
})
await Effect.runPromise(test.pipe(Effect.scoped, Effect.provide(TestHost.layer())))
console.log(reads.join(" → "))
```

The handler sees `North:42 → South:42`. `RpcTest.makeClient` connects the generated client to real handlers in memory; the count measures handler calls, not network packets. To see the bug, replace `Layer.merge(session(account), Query.layer())` with `session(account)`. The first assertion after the click now finds **Printer**. The new client never gets asked: both readers found a fresh answer for `{ id: 42 }` in the old cache. `dropPrevious` can't help because the key itself matches.

### Put each dependency where it belongs

Read the program from the view towards the server:

1. `Caption` declares an input and a Query. `UiRpc.QueryService` derives its arguments, success and errors from `TicketTitle`. For a struct payload, pass `{ id: 42 }` directly. A void payload takes `{}`; a scalar string takes `{ payload: "…" }`.
2. `Caption` provides `Title.layer` because it knows which read it needs. The Layer still requires `Client`. A second feature can provide its own Query without changing the account switcher.
3. `Switcher` chooses the **client and cache lifetime**. When its key changes, it keeps its own Model, replaces the selected services, and remounts descendants. The new `Query.layer()` gives them an empty cache. A ticket editor below this point loses its draft. If switching must ask for confirmation, do that before changing the key.

A keyed provide is different from changing a child's view key. Use a new child key to replace the child **including its Model**. Use a keyed provide to change the environment beneath a Model you intend to keep. Neither automatically partitions persisted entries or browser history. On account change also clear account-specific routes, cursors and selections before the first read, isolate or clear [persisted query data](../systems/ui#querypersistence), and decide which Models and results may be [restored](../systems/ui#router). On the server the request owns the query cache. The server must authorize every operation.

`staleTime: "Infinity"` makes the experiment repeatable: age never makes the answer stale. In a live app it needs an explicit refresh policy. Use a finite `staleTime` for age-based reuse, `refetchInterval` for polling, or a [Subscription](../systems/ui#subscription) for change notifications. A notification can issue a silent Command whose `invalidates` selects affected entries. Plan for missed events on reconnect. Invalidating the UI cache can't fix an outdated answer returned by a second cache in the client.

### When to derive the operation

| What the screen does | Start with | What remains your decision |
| --- | --- | --- |
| Reads or writes one RPC | `UiRpc.QueryService` or `UiRpc.CommandService` | Cache age, invalidation, and how to present domain errors. Use `UiRpc.StreamService` for a streaming RPC. |
| Calls a typed HTTP endpoint | `UiHttpApi.QueryService` or `UiHttpApi.CommandService` | Supply the client, select `group` and `endpoint`, and map custom `args` through `request`. |
| Joins calls, applies a domain rule, or substitutes the whole backend in a test | `Query.Service` or `Command.Service` with `toLayer` | Capture the ordinary Effect service once per Layer build and keep the UI contract small. |

The generated Commands use `runGroup` for concurrency grouping because `group` selects the contract. The plain constructor uses `group`. When moving behind a service, recheck the args at every call, including `get`, `entry`, `set` and test fixtures. The transport's request shape needn't be the UI's cache key. See how [UiRpc](../systems/ui#uirpc) and [UiHttpApi](../systems/ui#uihttpapi) keep sensitive transport details out of serialized failures.

## Save the revision you edited

Suppose the title is `Printer` at revision 7. You type `Paper jam`. While you type, a colleague saves `Out of toner` at revision 8. If `ClickedSave` reads the revision from the latest query, your stale edit claims to be based on **8**. Even a perfect server-side revision check will accept it.

Instead, take a snapshot **at the first edit**. While the draft is `null`, the field follows the query. Once the user edits, the draft owns both the text and its base revision. A refresh may change the comparison displayed alongside it, never the base sent to the server.

This service has one ticket. The server checks and changes its revision in one synchronous operation. In a database, use a conditional update that checks the revision in the write itself. The save returns only a revision number, so the editor must distinguish **the write committed** from **we could read it back**.

Read the example through three handlers. `UpdatedTitle` chooses the base just once. `ClickedSave` sends that draft unchanged. `SucceededSave` gets a receipt and decides whether to release the draft. The `outcome` field holds `null` before a reply, `"Conflict"` after a rejected edit, or a revision number after a commit. Try predicting when the Save button should become usable again.

<!-- effect-example id=ui-ticket-conflict check=run runtime=ui-ticket-conflict -->
```ts
// @effect-diagnostics experimentalApiUsage:off
import assert from "node:assert/strict"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"

const Ticket = Schema.Struct({ title: Schema.String, revision: Schema.Int })
type Ticket = typeof Ticket.Type
class Tickets extends Context.Service<Tickets, {
  readonly read: Effect.Effect<Ticket, "Offline">
  readonly save: (draft: Ticket) => Effect.Effect<number, "Conflict">
}>()("desk/Tickets") {}

class Detail extends Query.Service<Detail>()("desk/Detail", {
  success: Ticket, error: Schema.Literal("Offline"), staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(Effect.map(Tickets, (tickets) => () => tickets.read))
}
class Refresh extends Command.Service<Refresh>()("desk/Refresh", {
  invalidates: () => [Detail]
}) {
  static readonly layer = this.toLayer(() => Effect.void)
}
class Save extends Command.Service<Save>()("desk/Save", {
  args: { draft: Ticket }, success: Schema.Int, error: Schema.Literal("Conflict"),
  invalidates: () => [Detail]
}) {
  static readonly layer = this.toLayer(Effect.map(Tickets, (tickets) =>
    ({ draft }) => tickets.save(draft)))
}

const Message = UiSchema.TaggedEnum({
  UpdatedTitle: { title: Schema.String }, ClickedSave: {}, ClickedRefresh: {},
  ClickedDiscard: {}, SucceededSave: { revision: Schema.Int }, FailedSave: {}
})
const current = (result: Query.Result<typeof Detail>) =>
  AsyncResult.isSuccess(result) && !result.waiting ? result.value : undefined

const Editor = Html.component({
  name: "Editor",
  model: Schema.Struct({
    draft: Schema.NullOr(Ticket),
    outcome: Schema.NullOr(Schema.Union([Schema.Int, Schema.Literal("Conflict")]))
  }),
  restore: false,
  message: Message,
  queries: { detail: { query: Detail, args: () => ({}) } }
}).make({
  init: () => ({ draft: null, outcome: null }),
  update: {
    UpdatedTitle: ($, { title }) => {
      const base = $.model.draft ?? current($.queries.detail)
      return base ? $.evolve({ draft: { ...base, title }, outcome: null }) : $.model
    },
    ClickedRefresh: ($) => $.run(Refresh.make({})),
    ClickedDiscard: ($) => current($.queries.detail) ? $.evolve({ draft: null, outcome: null }) : $.model,
    ClickedSave: ($) => {
      const draft = $.model.draft
      if (!draft || $.model.outcome !== null) return $.model
      return $.run(Save.make({ draft }).pipe(
        Command.match({
          onSuccess: (revision) => Message.SucceededSave({ revision }),
          onFailure: () => Message.FailedSave()
        }),
        Command.afterRefetch("2 seconds")
      ))
    },
    FailedSave: ($) => $.evolve({ outcome: "Conflict" }),
    SucceededSave: ($, { revision }) => $.evolve({
      outcome: revision,
      draft: current($.queries.detail)?.revision === revision ? null : $.model.draft
    })
  },
  view: (h, { draft, outcome }) => {
    const result = h.queries.detail
    const last = Option.getOrUndefined(AsyncResult.value(result))
    const latest = current(result)
    const saving = h.isRunning(Save)
    const compare = draft !== null && outcome !== null
    return h.main(
      h.button.on("click", Message.ClickedRefresh()).children("Refresh"),
      h.p(last ? `Last read: ${last.title} r${last.revision}` : "No result yet"),
      h.p(result.waiting ? "Reading…" : AsyncResult.isFailure(result) ? "Read failed" : ""),
      h.p(draft ? `Editing from r${draft.revision}` : ""),
      h.input.attr("aria-label", "Title").value(draft?.title ?? last?.title ?? "")
        .disabled(saving || compare || (!draft && !latest))
        .on("input", ({ value }) => Message.UpdatedTitle({ title: value })),
      h.button.disabled(saving || compare || !draft).on("click", Message.ClickedSave()).children("Save"),
      h.button.disabled(saving || !draft || !latest ||
        (typeof outcome === "number" && latest.revision < outcome))
        .on("click", Message.ClickedDiscard()).children("Discard draft"),
      h.output(outcome === null ? "" : outcome === "Conflict" ? "Conflict: compare your draft" :
        `Saved r${outcome}${compare ? "; check latest before discarding" : ""}`)
    )
  }
}).pipe(Component.provide([Detail.layer, Refresh.layer, Save.layer]))

let row: Ticket = { title: "Printer", revision: 7 }
let offline = false
const backend = Layer.succeed(Tickets, {
  read: Effect.suspend(() => offline ? Effect.fail("Offline" as const) : Effect.succeed(row)),
  save: (draft) => Effect.suspend(() => {
    if (row.revision !== draft.revision) return Effect.fail("Conflict" as const)
    row = { title: draft.title, revision: row.revision + 1 }
    return Effect.succeed(row.revision)
  })
})

const test = Effect.gen(function*() {
  const play = yield* HtmlPlay.make(Editor, {})
  const title = HtmlLocator.role("textbox", { name: "Title" })
  const save = HtmlLocator.role("button", { name: "Save" })
  const notice = Locator.tag("output")
  yield* play.type(title, "Paper jam")
  row = { title: "Out of toner", revision: 8 }
  yield* play.click("Refresh")
  yield* play.expect(Locator.tag("main")).toHaveText(/Last read: Out of toner r8/)
  yield* play.expect(Locator.tag("main")).toHaveText(/Editing from r7/)
  yield* play.expect(title).toHaveValue("Paper jam")
  yield* play.click("Save")
  yield* play.expect(notice).toHaveText("Conflict: compare your draft")
  assert.equal(row.revision, 8)

  yield* play.click("Discard draft")
  yield* play.expect(title).toHaveValue("Out of toner")
  yield* play.type(title, "Replace toner")
  offline = true // Only the read path is down. The write can still commit.
  yield* play.click("Save")
  assert.equal(row.revision, 9)
  yield* play.expect(notice).toHaveText("Saved r9; check latest before discarding")
  yield* play.expect(title).toHaveValue("Replace toner")
  yield* play.expect(Locator.tag("main")).toHaveText(/Last read: Out of toner r8/)
  yield* play.expect(Locator.tag("main")).toHaveText(/Read failed/)
  yield* play.expect(save).toBeDisabled()
  yield* play.expect(HtmlLocator.role("button", { name: "Discard draft" })).toBeDisabled()

  offline = false
  yield* play.click("Refresh")
  yield* play.click("Discard draft")
  yield* play.expect(title).toHaveValue("Replace toner")
  yield* play.type(title, "Resolved")
  yield* play.click("Save")
  yield* play.expect(notice).toHaveText("Saved r10")
  yield* play.expect(title).toHaveValue("Resolved")
  yield* play.expect(save).toBeDisabled()
})
await Effect.runPromise(test.pipe(
  Effect.scoped,
  Effect.provide(backend.pipe(Layer.provideMerge(TestHost.layer())))
))
console.log("conflict at r8 → saved r9 despite read failure → confirmed r10")
```

### Read the trace in two columns

| What the server knows | What the editor can prove |
| --- | --- |
| Another writer committed r8. | Refresh shows `Out of toner` at r8. The field still says `Paper jam`, based on r7. Save sends r7 and the server rejects it. |
| Our next write committed r9. The read path failed. | The receipt says r9. The last successful read still says r8. Keep `Replace toner`, show the read error, and offer Refresh. Don't repeat the write. |
| Reads work again. | After Refresh the user can discard the local copy and work from r9. |
| The final write committed r10. | The settled read matches the receipt. Release the draft and let the field follow the query again. |

Try two changes independently. Send `current($.queries.detail)!.revision` instead of the draft revision in `ClickedSave`: the conflict assertion now sees `Saved r9`. Change the refetch budget to zero instead: the last success can arrive before the query, so the conservative handler keeps the draft. Both versions can type-check. The first loses someone else's edit; the second changes when we have enough evidence to release ours.

`Command.afterRefetch` controls **when the success message arrives**. It waits for watched entries invalidated by this run, up to the budget. A failed refetch ends its wait too. The mutation doesn't fail just because the read failed, nor does a timeout stop the refresh. If a colleague commits r11 before our r10 success arrives, the latest read may already be r11. Equality with the receipt, rather than `>=`, prevents us from treating their revision as our own. This example deliberately requires a human decision after any mismatch. A production editor could offer a three-way merge if it also kept the original text.

If the write returns a full, authorized row, declare `writes: (row) => [Detail.set({}, row)]` alongside `invalidates`. The cache can store that entry fresh and skip waiting for a reread of it. In a list/detail application also invalidate the affected lists: changing a title can move a row to another page or remove it from search results. A receipt alone cannot tell you the new ordering. An optimistic `patch` changes what watchers see while work is pending; it proves nothing about what committed.

### Keep a usable result through an error

`AsyncResult` answers three separate questions. What happened on the last attempt? Is the query waiting? Is there a value we can still show? `AsyncResult.value` can find a previous success inside a failure. The editor uses that for display and a stricter test, a non-waiting `Success`, before replacing text. Even that test says nothing about a newer write the server hasn't told us about.

| Situation | Display | Allow it to replace a draft? |
| --- | --- | --- |
| Disabled binding (`args` returned `undefined`) | Prompt for a selection. | No. `Initial` alone doesn't mean loading. |
| First fetch, no answer yet | Loading state. | No. |
| Same ticket refreshing | Keep the last answer and mark it as refreshing. | No. |
| Refresh failed after a success | Show the previous answer, the error and a retry for the **read**. | No. |
| Different ticket selected | Key the editor by ticket ID. Set `dropPrevious: true` on a reused detail binding. | Start a different editor after dealing with unsaved changes. |
| Matching, settled revision | Show the confirmed result. | Yes, for the matching save or an explicit user choice. |

In a list, keeping the data isn't enough. If the failure branch replaces the list with an error page, the runtime unmounts every row editor. Render the alert **beside** the list. Key the list container as well as the rows if a conditional sibling of the same tag precedes it. A row key can't save a child whose parent disappeared.

## Decide what should survive navigation

An editor can own `Save` here because the test never takes it off screen during a save. In a real desk, closing a tab interrupts work issued by that instance. It doesn't undo a write the server already accepted. To let the user leave, issue the Command from a longer-lived screen and correlate results by ticket ID. The same rule applies to an optimistic delete: let the list issue it, or its own patch may unmount the row that owns the work.

`h.isRunning(Save)` describes this issuer. It prevents an ordinary second click through disabled controls. It doesn't coordinate two editors or reject a second message sent some other way. For reducer-level exclusion, model the pending submission explicitly and test repeated messages. For server-side exclusion, keep the revision check. [Command modes](../systems/ui#command) only order local runs in the same group.

For a searchable desk, let the [Router](../systems/ui#router) own the committed search, sort and cursor. Key a page by `printPath` if search changes should retain the page Model. Reset the cursor when the search or sort changes. A binding's `debounce` can delay any changed arguments that need a fetch, including a page turn. If only typing should wait, start a dependency-keyed `Subscription` for the typed input and keep reading the **whole previous request** until it settles. A filter click or Back cancels that wait and selects the new request immediately. Test 249 ms and then 1 ms for a 250 ms delay, plus a Back action during the wait.

## Choose a test that can catch the mistake

| Suspected mistake | Smallest useful check |
| --- | --- |
| Save took the latest revision instead of the draft's | In a Story, load r7, edit, load r8, then inspect the issued `Save` arguments. Resolve it with the underlying revision or fail it with `"Conflict"`; let `Command.match` do the mapping. |
| A button sends the wrong message or has the wrong accessible name | Give an `HtmlScene` a snapshot, find the button by role and name, and assert the outgoing `sent` message. |
| Two readers disagree, a service was captured too early, or a cache crossed accounts | Use `HtmlPlay` over `TestHost` with the real providers, Queries and Commands. Count calls below the cache and assert what both readers show. |
| The browser loses focus, follows an unexpected link or restores a draft | Exercise a real browser, including Back and reload. A test host doesn't run DOM mount bodies or a real navigation stack. |

An inner `Component.provide` wins over an outer one. For a focused test expose the bare component before providing its services. For the whole tree replace the dependency **below** the real UI adapters, as the editor replaces `Tickets`. Build test services over `TestHost.layer()` with `Layer.provideMerge` when their fibers must run on the host scheduler. The [concise UI reference](../systems/ui#testing-components) covers the other test tools; the [testing guide](testing-an-effect-application) covers service substitution and virtual time.
