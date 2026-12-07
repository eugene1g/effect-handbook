# Chat Bots

`effect/chat` builds chat bots on Effect. You write a bot once against a small core: a `ChatHandler` receives inbound `ChatEvent`s (messages, reactions, stop requests), the `Chat` service posts, edits, reads history, and starts threads at a `ChatThread` address, and `ChatInteraction` turns typed buttons, selects, modals, and slash commands into handlers with private (`ephemeral`) and deferred replies. `ChatMarkdown` splits long Markdown at block boundaries and streams model output into a message without cutting a grapheme cluster or a code fence in half. Platform adapters register themselves in the `Chat` router: `@effect/chat-slack`, `@effect/chat-discord`, `@effect/chat-teams`, `@effect/chat-telegram`, and `@effect/chat-whatsapp`. `ChatTest` runs the whole stack in memory and ships the conformance suite every adapter must pass.

Every module in the family is `@stability unstable`.

**Not the same `Chat` as `effect/ai`.** [`effect/ai/Chat`](ai-language-models#chat) is LLM conversation state: a prompt history that each model turn extends. `effect/chat/Chat` is the outbound service of a chat-platform bot. They combine naturally — keep one AI `Chat` session per chat thread, keyed by `ChatThread.toString(thread)`, and stream its output into the thread with `ChatMarkdown.stream` (see [An LLM-backed bot](#an-llm-backed-bot)). Import one of them under an alias when a file needs both.

| Job | Reach for |
| --- | --- |
| React to messages, reactions, and stop clicks | `ChatHandler.layer` receiving `ChatEvent`s |
| Post, edit, delete, read history, open a thread | `Chat.Chat`, addressed by `ChatThread` |
| Buttons, selects, modals, slash commands | `ChatInteraction` definitions, `group(...).toLayer`, `ChatInteraction.layer` |
| Answer a command privately, or later | `ChatInteraction.respond` / `ChatInteraction.defer` + `Chat.followUp` |
| Post Markdown of any length, or stream LLM deltas | `ChatMarkdown.post` / `ChatMarkdown.stream` |
| Recover from a platform failure | `ChatError` reasons and their `retry` value |
| Know what a platform can do before calling it | `Chat.descriptor(platform)` — `ChatAdapter.Descriptor` |
| Test a bot without a platform, or certify an adapter | `ChatTest.layer`, `ChatTest.conformance` |
| Keep LLM conversation memory | [`effect/ai/Chat`](ai-language-models#chat), not this family |

## A bot end to end

A handler that answers a mention with a button, a typed handler for the click, and the Slack adapter mounted on an HTTP server. Swapping platforms changes only the adapter layers; the handlers stay the same.

```ts
import { createServer } from "node:http"
import { NodeCrypto, NodeHttpServer } from "@effect/platform-node"
import { SlackChat } from "@effect/chat-slack"
import { Config, Effect, Layer, Schema } from "effect"
import { Chat, ChatHandler, ChatInteraction, ChatMessage } from "effect/chat"
import { FetchHttpClient, HttpRouter } from "effect/http"

const Deploy = Schema.Struct({ version: Schema.String })

// A typed button: the value is encoded into the element and decoded for the handler.
const Approve = ChatInteraction.button("approve", { label: "Approve", style: "primary", value: Deploy })

// Inbound events. Accept fast: success means the event is yours.
const Bot = ChatHandler.layer(Effect.fnUntraced(
  function*(event) {
    if (event._tag !== "MessageCreated" || !ChatMessage.mentionsSelf(event.message)) return
    const chat = yield* Chat.Chat
    yield* chat.post(event.thread, {
      markdown: "Deploy **v1.4.2**?",
      actions: [Approve.of({ version: "v1.4.2" })]
    })
  },
  // Refuse only what a redelivery can fix; the platform then sends the event again.
  Effect.catchTag("ChatError", (error) =>
    error.retry === "retry" ? Effect.fail(new ChatHandler.NotAccepted()) : Effect.logWarning("reply failed", error))
))

// Clicks answer by return value, within the platform's 3 seconds, and have no error channel.
const Interactions = ChatInteraction.group(Approve).toLayer({
  approve: (click) =>
    Effect.gen(function*() {
      const chat = yield* Chat.Chat
      yield* chat.edit(click.thread, click.messageId, { markdown: `Deploying **${click.value.version}**.` })
    }).pipe(
      Effect.catchTag("ChatError", (error) => Effect.logWarning("edit failed", error)),
      Effect.as(ChatInteraction.ack)
    )
}).pipe(Layer.provideMerge(ChatInteraction.layer()))

const Slack = Layer.unwrap(Effect.gen(function*() {
  const signingSecret = yield* Config.Redacted("SLACK_SIGNING_SECRET")
  const appId = yield* Config.String("SLACK_APP_ID")
  const Routes = Layer.mergeAll(
    SlackChat.layerWebhook({ path: "/slack/events", signingSecret, appId }),
    SlackChat.layerInteractivity({ path: "/slack/interactivity", signingSecret, appId })
  )
  return HttpRouter.serve(Routes).pipe(
    Layer.provide(SlackChat.layer({
      botToken: yield* Config.Redacted("SLACK_BOT_TOKEN"),
      teamId: yield* Config.String("SLACK_TEAM_ID")
    }))
  )
}))

// The entry point runs it: Layer.launch(Main).pipe(NodeRuntime.runMain)
export const Main = Slack.pipe(
  Layer.provide([Bot, Interactions]),
  // One router and one adapter registry, shared by the adapters and the handlers.
  Layer.provide(Chat.layer),
  Layer.provide([
    NodeHttpServer.layer(createServer, { port: 3000 }),
    FetchHttpClient.layer,
    NodeCrypto.layerMac // the webhook signature check
  ])
)
```

The wiring rules:

- **`Chat.layer` is the base.** It provides the `Chat` router and an empty `ChatAdapter.Registry`; every adapter layer registers into that registry, and a platform you do not want is a layer left out. Several adapters can share one router; `Chat` routes each call by `thread.platform` and fails with reason `NoAdapter` for an unregistered platform.
- **Two services, two jobs.** `ChatHandler` receives `ChatEvent`s, which are at-least-once and must be accepted quickly. `ChatInteraction.Handler` receives clicks, submits, and commands, which need an answer inside the platform's 3 seconds and so answer by return value. A bot with no interactive elements needs no `ChatInteraction` layer.
- **Do slow work after accepting.** An adapter answers the platform only after `handle` returns, and Slack answers `503` (so Slack redelivers) past a 2.5 second deadline. Forking the work and returning loses it on a crash, so hand anything slow — a model call — to a durable queue or worker and accept the event.

## An LLM-backed bot

Keep conversation memory in an `effect/ai` `Chat` per thread and stream the model's text deltas into the chat thread. `ChatMarkdown.stream` uses the platform's native stream when there is one (Slack, given a `recipient`), and otherwise posts and then edits at the adapter's write interval.

```ts
import { Effect, Stream } from "effect"
import { Chat as AiChat, type Response } from "effect/ai"
import { type ChatEvent, ChatMarkdown, ChatThread } from "effect/chat"

// Run from a worker after the event was accepted, not inside ChatHandler.handle.
export const answerInThread = Effect.fnUntraced(function*(event: ChatEvent.MessageCreated) {
  const sessions = yield* AiChat.Persistence
  // One persisted model conversation per chat thread.
  const session = yield* sessions.getOrCreate(ChatThread.toString(event.thread))
  const deltas = session.streamText({ prompt: event.message.text }).pipe(
    Stream.filter((part): part is Response.TextDeltaPart => part.type === "text-delta"),
    Stream.map((part) => part.delta)
  )
  const result = yield* ChatMarkdown.stream(event.thread, deltas, { recipient: event.message.author.id })
  return result.parts.map((part) => part.messageId)
})
```

The effect needs `AiChat.Persistence` (`AiChat.layerPersisted({ storeId })`), a `LanguageModel`, and `Chat.Chat` plus `ChatAdapter.Registry` from `Chat.layer`. It fails with a `ChatMarkdownError<AiError>` that says which text the platform confirmed, which is uncertain, and which was never sent. A user's stop click (Slack's stop button) arrives as a `StopRequested` event; end the delta stream with `Stream.interruptWhen` or `Stream.haltWhen` so a `Result` with `stopped: true` still comes back.

## Chat

`effect/chat/Chat` — unstable

The routed outbound service. `Chat.Chat` has the same ops as every adapter — `post`, `edit`, `delete`, `fetchMessage`, `history`, `download`, `startThread`, `getThread`, `opener`, `getUser`, `followUp` — plus `descriptor(platform)`, and routes each by the address's platform.

`getUser(platform, id, { in })` takes the platform first because a bare user id names none; `followUp` is routed by the deferred command's thread.

- **`post` never splits.** Markdown must fit `limits.messageLength` in the adapter's own unit, or the call fails `TooLarge` before reaching the platform; use [`ChatMarkdown.post`](#chatmarkdown) for text of any length.
- **Nobody is notified by default.** Mentions in posted Markdown do not ping, and link previews are off; each adapter's scoped `withPostOptions` opts in (`SlackChat.withPostOptions({ notify: { users: [...] } })`, `DiscordChat.withPostOptions(...)`). Command answers and follow-ups never mention anyone.
- **`edit` replaces the whole message**, so an edit without `actions` removes the message's buttons.
- **`history` is a lazy stream**: `{ direction: "backward" }` newest first, `"forward"` oldest first, `from` exclusive. A thread's oldest message is its opener, which is addressed to the parent channel.
- **`startThread(channel, messageId)` is get-or-create**: the only way from a message to the thread under it.
- **`download(thread, attachment, { maxBytes })` streams** and fails `TooLarge` as soon as more than `maxBytes` arrive. Attachments never carry a URL.
- **Every op exists everywhere.** A platform without the capability fails with reason `Unsupported` naming it; read `descriptor(platform)` first to branch without a failed call.
- **Retries.** Adapters retry `retry` failures up to three times (the platform's `retryAfter`, otherwise exponential from 500 ms) and never retry `uncertain` ones. `Chat.withoutRetries(effect)` makes every adapter call inside it a single attempt; its name is provisional.
- Each call runs in a `Chat.<op>` span with `chat.platform` and `chat.op` attributes, and on failure `chat.error.reason` and `chat.error.retry`.

```ts
import { Effect, Stream } from "effect"
import { Chat, ChatThread } from "effect/chat"

export const summarizeLastTen = (thread: ChatThread.ChatThread) =>
  Effect.gen(function*() {
    const chat = yield* Chat.Chat
    const { capabilities } = yield* chat.descriptor(thread.platform)
    if (!capabilities.has("history")) return []
    return yield* chat.history(thread, { direction: "backward" }).pipe(
      Stream.take(10),
      Stream.map((message) => `${message.author.name ?? message.author.id}: ${message.text}`),
      Stream.runCollect
    )
  })
```

**Reach for it when** a bot writes to or reads from a platform; the handlers above receive what the platform sends.

## ChatThread

`effect/chat/ChatThread` — unstable

The address of a channel, thread, or direct conversation: `{ platform, id }`, where `id` is opaque to the core and owned by the adapter (Slack `{team}/{channel}` or `{team}/{channel}/{threadTs}`, Discord the channel snowflake, Telegram `{chatId}` or `{chatId}/{topicId}`, WhatsApp `{phoneNumberId}/u/{user}`).

Each adapter exports `thread(...)` and `parts(thread)` helpers for its own format. The address does not say which kind it is; `ChatEvent.MessageCreated.kind` and `Chat.getThread` do.

`ChatThread.make`, `equals`, `toString` (`{platform}:{id}`), `fromString` (splits at the first `:`, `None` when either part is empty), and the `ChatThread.FromString` codec. The string form is frozen because it is meant to be persisted as session keys, entity ids, and URLs.

```ts
import { ChatThread } from "effect/chat"

const thread = ChatThread.make("slack", "T1/C1/1716900000.000100")
const key = ChatThread.toString(thread) // "slack:T1/C1/1716900000.000100"
ChatThread.fromString(key) // Option.some(thread)
```

## ChatEvent

`effect/chat/ChatEvent` — unstable

The inbound events, as Schemas: `MessageCreated` (`thread`, `kind`: `"channel" | "thread" | "direct"`, `message`, `raw`), `ReactionAdded` / `ReactionRemoved` (`emoji` as Unicode or `custom:{name}`; on Slack `thread` is the channel even for a threaded message), and `StopRequested` (a user asked the bot to stop; nothing has been stopped yet, and an empty `messageIds` does not mean no stream is open). The union is **open** — later versions add members such as edits and deletes — so a `switch` over `_tag` needs a `default`.

Delivery is at-least-once and the library keeps no seen-store: `ChatEvent.dedupeKey(event)` gives two deliveries of one event the same key (`message/{thread}/{id}`, `reaction/.../added`, `stop/{thread}/{id}`), and Slack's `message` and `app_mention` for one message share a key.

## ChatMessage

`effect/chat/ChatMessage` — unstable

A message read from a platform, the same shape on every read path (events, `fetchMessage`, `history`): `id`, `thread` (the address it was posted to, which never changes), `author` (`id`, best-effort `name`, `isBot`, `isSelf`), `text`, `mentions` (UTF-16 offsets into `text`, with `isSelf`), optional `replyTo`, `attachments` (ids only), `timestamp`, and `raw`.

`text` is the platform's own content verbatim, mention tokens and code fences included — not outbound Markdown, so do not post it back as is. The one exception: Slack renders the bot's own `rich_text` messages back as Markdown (link destinations keep their parentheses). `ChatMessage.mentionsSelf(message)` tests for a mention of the bot; `repliesToSelf(message)` for a reply to one of its messages, which is not a mention. Slack messages carry no `replyTo`.

## ChatHandler

`effect/chat/ChatHandler` — unstable

The service adapters call for every inbound event. `ChatHandler.layer(handle, { deliverSelf? })` is its only constructor: it drops the bot's own messages unless `deliverSelf: true` (other bots' messages arrive with `author.isBot`), runs each event in a `ChatHandler.handle` span and its own `Scope`, and removes `Scope` from the requirements.

Success means the event is the consumer's; failing with `ChatHandler.NotAccepted` refuses it. What a refusal does is the transport's: Slack, Teams, Telegram, and WhatsApp webhooks answer `503` so the platform redelivers, Telegram polling retries up to `maxAttempts`, Discord's `layerGateway` logs and drops, and `layerDispatchHook` resumes the gateway session to replay it. `NotAccepted` has no fields, so log the reason before failing.

## ChatInteraction

`effect/chat/ChatInteraction` — unstable

Typed buttons, selects, modals, and slash commands, and the `Handler` service that receives their clicks, submits, and commands.

A definition carries an id and the value schemas; `of` (elements) and `open` (modals) build what is posted, and a `group(...).toLayer({...})` registers one handler per id, with its services provided. `ChatInteraction.layer({ unhandled? })` provides the routing `Handler` and the `Registry` group layers register into; stack groups with `Layer.provideMerge`. Two definitions with one id — commands included — are a defect when the layer is built.

| Definition | Handler receives | Handler answers |
| --- | --- | --- |
| `button(id, { label, style?, value? })` | `Click<Value>` | `ack`, or `Modal.open(...)` |
| `select(id, { placeholder?, value? })`, options given to `of` | `Selected<Value>` | `ack`, or `Modal.open(...)` |
| `modal(id, { title, submitLabel?, metadata?, fields })` with `textInput`, `choice`, `selectInput`, `text` fields | `Submit<Metadata, Values>` | `close`, or `errors({ field: "message" })` (only the modal's input ids type-check) |
| `command(id, { description, argument? })` | `CommandInvoked` (`text` is everything after the name) | `respond({ markdown, actions?, visibility? })`, `defer(command, { visibility? })`, or `Modal.open(...)` |

- **Values travel encoded.** `encodeValue` sends a string-only schema as is and anything else as JSON through `Schema.toCodecJson`; a value posted under an older schema that no longer decodes is answered `ack`/`close` without calling the handler and reported to `unhandled` as `InvalidValue`. Value schemas may not need services.
- **Private and deferred answers.** `respond` and `defer` default to `visibility: "ephemeral"`. A platform without the `ephemeral` capability refuses a private answer through `Handler.refused` and never sends it publicly. `defer` is plain data (it can go on a queue) and holds the command's `raw`, which is a credential until `limits.followUpAge`; send the answer with `Chat.followUp(deferred, { markdown })`. One follow-up per deferral is the portable contract: a second posts another message on Slack and overwrites the first on Discord. A private answer has no message id that any op can use.
- **The deadline.** `ChatInteraction.handle(event, deadline)` is the one place the rule lives, and adapters call it with their share of the platform's 3 seconds (Slack 2.5 s, Discord 2 s, Teams 4 s, Telegram click 2.5 s / command 10 s). It gives `Late` past the deadline: a late click's handler keeps running detached (a late `OpenModal` is dropped and reported to `Handler.refused` as `NotFound` / `interaction_expired`), while a late submit or command is interrupted. A command that cannot finish in time returns `defer` first.
- **No dedupe key.** Slack and Discord do not redeliver interactions, but a submit can arrive twice after a late, interrupted first run. Telegram and WhatsApp do redeliver: use their adapter's `deliveryKey`.
- **Portable modals** keep a title of 24 characters or fewer, labels of 45 or fewer, at most 5 fields, and an id plus metadata under 100 characters. A modal the platform will not take fails only after the handler returned it, through `Handler.refused`. Text in a modal is plain, not Markdown.

```ts
import { Effect, Layer, Schema } from "effect"
import { Chat, ChatInteraction } from "effect/chat"

const Deploy = Schema.Struct({ version: Schema.String })

const Reject = ChatInteraction.button("reject", { label: "Reject", style: "danger", value: Deploy })
const RejectReason = ChatInteraction.modal("reject-reason", {
  title: "Reject deploy",
  metadata: Deploy,
  fields: { reason: ChatInteraction.textInput({ label: "Reason", multiline: true }) }
})
const Summarize = ChatInteraction.command("summarize", { description: "Summarize this channel" })

declare const summarize: (channel: string) => Effect.Effect<string>

export const Interactions = ChatInteraction.group(Reject, RejectReason, Summarize).toLayer({
  reject: (click) => Effect.succeed(RejectReason.open({ metadata: click.value })),
  "reject-reason": (submit) =>
    Effect.succeed(
      submit.values.reason.length < 10
        ? ChatInteraction.errors({ reason: "Say a bit more." })
        : ChatInteraction.close
    ),
  // Answer at once with a deferral; the summary follows privately when ready.
  summarize: (command) =>
    Effect.gen(function*() {
      const deferred = ChatInteraction.defer(command)
      const chat = yield* Chat.Chat
      yield* Effect.forkDetach(
        summarize(command.thread.id).pipe(
          Effect.flatMap((markdown) => chat.followUp(deferred, { markdown })),
          Effect.catchTag("ChatError", (error) => Effect.logWarning("follow-up failed", error))
        )
      )
      return deferred
    })
}).pipe(Layer.provideMerge(ChatInteraction.layer()))
```

Slash commands are registered with the platform by you: `DiscordChat.commandRequests(group)` gives Discord's create payloads, `TelegramChat.setCommands(group)` sends `setMyCommands`, and Slack reads commands from the app manifest. A portable name matches `^[a-z0-9_-]{1,31}$` (Telegram also rejects `-`).

**Reach for it when** a message carries buttons or selects, a click opens a form, or users invoke the bot with a slash command.

## ChatUi

`effect/chat/ChatUi` — unstable

The plain, already-encoded elements that go on the wire, into `ChatTest`, and into storage: `Button`, `LinkButton`, `Select` (the `Action` union `post` and `edit` take in `actions`), and `Modal` with `TextInput`, `SelectInput`, and `Text` elements.

`ChatInteraction` definitions build them; construct them directly with each schema's `make` only when you route clicks yourself. `ChatUi.linkButton({ label, url })` is the one element with no definition, because it produces no click. Adapters lay the flat `actions` list out in rows and check `limits.actionsPerMessage` and `limits.actionDataLength` before the call.

```ts
import { Effect } from "effect"
import { Chat, ChatThread, ChatUi } from "effect/chat"

export const announce = (thread: ChatThread.ChatThread) =>
  Effect.flatMap(Chat.Chat, (chat) =>
    chat.post(thread, {
      markdown: "The diff is ready.",
      actions: [ChatUi.linkButton({ label: "Open diff", url: "https://example.com/diff" })]
    }))
```

## ChatMarkdown

`effect/chat/ChatMarkdown` — unstable

Posting long and streamed Markdown through `Chat`, with one splitter that measures with the adapter's `measure`, cuts at block boundaries (after a blank line or a closed code fence; a closed code block that fits one message stays whole), otherwise at a line, whitespace, or grapheme cluster — never inside one — and closes and reopens a code fence across parts.

- **`ChatMarkdown.post(thread, markdown, options?)`** posts each part once, paced by `minWriteInterval`. `files` and `actions` go with the last part (which is cut to leave room for them). `unattachedNote` retries a post whose files were refused (`denied` with detail `file_refused`) without them, ending in your note. An empty input posts nothing.
- **`ChatMarkdown.stream(thread, deltas, options?)`** writes a `Stream<string>` as one reply: native appends with a `recipient` on an adapter that has `nativeStream` (falling back when the start fails `Unsupported`), otherwise post-then-edit, and on an adapter without `edit` (WhatsApp) each part is posted once when it is complete. An intermediate edit that fails `retry` or `uncertain` is dropped because the next edit carries the whole text. When the upstream fails or the call is interrupted, what arrived is written out within a short timeout and left posted. `stream` takes no files or actions: add them after the result with `chat.edit(thread, last.messageId, { markdown: last.markdown, actions })`.
- **Shared options:** `replyTo` (first part), `maxParts` (default 5) with `overflow: "fail" | { file: { name } }`, `minWriteInterval` (defaults to the adapter's), and `onPart`, which runs uninterruptibly for each created message so an interrupt cannot lose an id.
- **Results and errors.** `Result.parts` lists each message (`messageId`, `markdown` as sent, `text` from the input, `transport: "post" | "edit" | "native"`), and `stopped` reports a stop click. `ChatMarkdownError<E>` (a `Data.TaggedError`, not a Schema error) carries `posted`, `uncertain`, `remaining`, `remainingFence`, and a `cause` of `Chat`, `Upstream`, or `Overflow`; its `message` and `toJSON` leave the text out. A failure in the middle leaves earlier parts posted.

**Reach for it when** a reply may outgrow one message or arrives as a stream; use `Chat.post` only for text you know fits.

## ChatError

`effect/chat/ChatError` — unstable

Every chat op fails with one `ChatError` (`platform`, `op`, `reason`). The twelve reasons are `RateLimited` (with `retryAfter`), `Unsupported` (`capability`), `Transport`, `PlatformUnavailable`, `NoAdapter`, `Unauthenticated`, `Forbidden`, `NotFound`, `TooLarge` (`subject: "text" | "files"`), `InvalidRequest`, `InvalidResponse`, and `Unknown`. Each has a three-way `retry` value that `ChatError.retry` delegates to:

| `retry` | Means | Who retries |
| --- | --- | --- |
| `retry` | Nothing happened; safe to send again | Adapters, up to three times |
| `uncertain` | A write may or may not have landed (`Unknown`, a write's `Transport` / `PlatformUnavailable`) | Nobody automatically: reconcile first |
| `denied` | Sending again gives the same answer | Nobody |

`detail` is a redacted platform code such as `channel_not_found`, never message text or ids; `ChatError.fileRefused` (`"file_refused"`) and `ChatError.interactionExpired` (`"interaction_expired"`) are the core's fixed details. `cause` is unredacted (URLs, ids, payloads) and `toJSON` leaves it out, so logging the error does not print it. Match reasons with `Effect.catchReason("ChatError", "NotFound", ...)`; `ChatError.isChatError` is the guard.

```ts
import { Effect } from "effect"
import { Chat, ChatThread } from "effect/chat"

export const tryPost = (thread: ChatThread.ChatThread, markdown: string) =>
  Effect.flatMap(Chat.Chat, (chat) => chat.post(thread, { markdown })).pipe(
    Effect.asVoid,
    Effect.catchReason("ChatError", "Forbidden", (reason) => Effect.logWarning(`not allowed: ${reason.detail}`))
  )
```

## ChatAdapter

`effect/chat/ChatAdapter` — unstable

What an adapter implements, and what a caller reads about a platform.

`ChatAdapter.Descriptor` is static: `platform`, `capabilities` (a `ReadonlySet` of `ChatError.Capability`: `edit`, `delete`, `fetchMessage`, `history`, `download`, `files`, `replyTo`, `startThread`, `getThread`, `opener`, `getUser`, `nativeStream`, `buttons`, `selects`, `modals`, `modalErrors`, `commands`, `ephemeral`), a pure `measure(markdown, actions?)` upper bound, and `limits` (`messageLength`, `filesPerMessage`, `uploadBytes`, `minWriteInterval`, and when their capability is present `streamLength`/`streamAge`, `actionsPerMessage`, `actionDataLength`, `modalMetadataLength`, `modalFields`, `followUpAge`).

To write an adapter, implement `ChatAdapter.Ops` plus `descriptor` (and optionally a `NativeStream`) and register it with `ChatAdapter.layer(effect)`; registering a second adapter for a platform replaces the first. `checkMessageLength(descriptor, op, markdown, actions?)` fails `TooLarge` before the call, and `retrySafe(effect)` applies the shared retry policy (and honours `Chat.withoutRetries`). Deliver interactions through `ChatInteraction.handle`, and prove the result with [`ChatTest.conformance`](#chattest).

## ChatTest

`effect/chat/ChatTest` — unstable

`ChatTest.layer(options?)` builds `Chat`, its registry, and one fake adapter in memory (platform `"test"`, bot id `"bot"`, every capability on, code-point `measure`, 4,000 per message, 3 s interaction deadline on `Clock`). The `ChatTest.ChatTest` service drives it:

- `makeThread(kind?)`, `userPosts(thread, { text, mentionsSelf?, isBot?, ... })` (returns the event without delivering it), `deliver(event)` (calls your `ChatHandler`), `messages(thread)`, and `calls` (every attempt, in order).
- `failNext(op, reason, { times?, landed? })` injects faults — `landed: true` performs the write anyway, as `uncertain` means; `times: 0` schedules none. `refuseFiles`, `clickStop`, and `closeStream` drive files and native streams.
- `click(messageId, id, { option? })`, `command(thread, id, { text? })`, and `submit(from, opened, values)` build interactions from what the fake stored; `interact(event)` delivers one through `ChatInteraction.handle` plus the fake's own modal and command checks. The fake's `followUp` succeeds once per deferral and fails a second call, stricter than any platform.

Options set `platform`, `selfId`, `capabilities`, `limits`, `measure`, and `interactionDeadline`; two layers merged with different platforms share one `Chat`, so routing is testable.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { Chat, ChatError, ChatHandler, ChatInteraction, ChatMessage, ChatTest } from "effect/chat"

const Approve = ChatInteraction.button("approve", {
  label: "Approve",
  value: Schema.Struct({ version: Schema.String })
})

const Bot = ChatHandler.layer(Effect.fnUntraced(
  function*(event) {
    if (event._tag !== "MessageCreated" || !ChatMessage.mentionsSelf(event.message)) return
    const chat = yield* Chat.Chat
    yield* chat.post(event.thread, { markdown: "Deploy?", actions: [Approve.of({ version: "v2" })] })
  },
  Effect.catchTag("ChatError", (error) => Effect.logWarning("reply failed", error))
))

const Interactions = ChatInteraction.group(Approve).toLayer({
  approve: (click) =>
    Effect.flatMap(Chat.Chat, (chat) => chat.edit(click.thread, click.messageId, { markdown: `Deploying ${click.value.version}` })).pipe(
      Effect.catchTag("ChatError", (error) => Effect.logWarning("edit failed", error)),
      Effect.as(ChatInteraction.ack)
    )
}).pipe(Layer.provideMerge(ChatInteraction.layer()))

const TestBot = Layer.mergeAll(Bot, Interactions).pipe(Layer.provideMerge(ChatTest.layer()))

it.effect("replies to a mention and handles the click", () =>
  Effect.gen(function*() {
    const test = yield* ChatTest.ChatTest
    const thread = yield* test.makeThread()
    yield* test.deliver(yield* test.userPosts(thread, { text: "ship it", mentionsSelf: true }))
    const [, reply] = yield* test.messages(thread)
    if (reply === undefined) return assert.fail("no reply")
    assert.strictEqual(reply.author.isSelf, true)

    const answer = yield* test.interact(yield* test.click(reply.id, "approve"))
    assert.strictEqual(answer._tag, "Ack")
    const [, edited] = yield* test.messages(thread)
    assert.strictEqual(edited?.text, "Deploying v2")

    // A refused post is logged by the handler; nothing new appears.
    yield* test.failNext("post", new ChatError.Forbidden({ detail: "not_in_channel" }))
    yield* test.deliver(yield* test.userPosts(thread, { text: "again", mentionsSelf: true }))
    assert.strictEqual((yield* test.messages(thread)).length, 3)
  }).pipe(Effect.provide(TestBot)))
```

**Adapter conformance.** `ChatTest.conformance({ platform, thread, userPosts, parseMention, refuseFiles?, failNext?, interactions? })` returns the rules every adapter obeys as plain Effects keyed by stable rule name, so any runner can execute them, against the fake or live. A rule is never skipped: a missing capability turns it into its inverse (the op must fail `Unsupported`), so a descriptor that lies in either direction fails. Run it on a live `Clock`. `checkMessage`, `checkEvent`, and `checkInteraction` assert per-value invariants for fixture tests; each adapter exports a `parseMention` for them. Failures are `ChatTest.ConformanceFailure` (`rule`, `expected`, `actual`).

**Reach for it when** testing a bot's handlers without a platform, or certifying a third-party adapter.

## Platform adapters

Each adapter package exports one namespace with the same shape: a `layer` that registers the adapter (and provides its own service for platform-only calls such as `SlackChat.user` or `WhatsAppChat.sendTemplate`), transport layers that verify inbound requests and call your `ChatHandler`, pure `normalize` / `normalizeInteraction` functions for your own transport, `thread` / `parts` address helpers, a scoped `withPostOptions`, and `parseMention` for `ChatTest`. Adapter layers need an `HttpClient` and the `ChatAdapter.Registry` from `Chat.layer`; webhook layers also need `HttpRouter`. Signature checks use the `effect/crypto` services, which no adapter provides: use `NodeCrypto.layerMac` (or the Bun, Deno, browser equivalent), or `Mac.layerWebCrypto` with `SecureRandom.layerWebCrypto` on Workers.

| Package | Layers | Inbound transport and verification | Configuration and secrets | Default capabilities | Platform limits |
| --- | --- | --- | --- | --- | --- |
| `@effect/chat-slack` | `SlackChat.layer({ botToken, teamId })`, `layerWebhook`, `layerInteractivity` | Events API webhook and a separate Interactivity URL (buttons, modals, slash commands), both checking the `v0` HMAC signature within five minutes (`401`) and dropping other apps' payloads; `503` on refusal or past a 2.5 s deadline so Slack retries; Socket Mode through `normalize` / `SlackChat.interaction` | Bot token, `teamId`, signing secret, `appId`; needs `Mac`; one workspace per layer | Everything except `replyTo`, including `nativeStream` (with stop button), `modalErrors`, `commands`, `ephemeral` | 12,000 code points per message; 10 files, 1 GiB; writes 1 s apart, edits to one message 3 s apart; native stream 10 min; 25 elements, id + value 2,000; modal title 24; `followUp` within 30 min (up to 5) |
| `@effect/chat-discord` | `DiscordChat.layer` (over dfx's `DiscordREST`), `layerGateway`, `layerGatewayInteractions`, `layerDispatchHook` | dfx gateway (long-running process), or `layerDispatchHook` so a restarted host resumes and replays unacknowledged events; `dispatch` / `interaction` accept payloads from your own transport — an HTTP interactions endpoint must verify Discord's request signature itself | Bot token, intents, and sharding in your dfx config; privileged Message Content intent; `applications.commands` scope; register commands with `commandRequests(group)`; peer dependency `dfx` ^1.1.2 | Everything except `nativeStream` and `modalErrors` | 2,000 code points; 10 files, 10 MiB; writes 1.5 s apart; up to 5 action rows, 25 elements; `custom_id` data 99; modals 5 fields, title and labels 45; `followUp` overwrites, within 15 min |
| `@effect/chat-teams` | `TeamsChat.layer({ appId, tenantId, credentials, cloud?, interactionKeys?, modalButtons?, unverified? })`, `layerWebhook({ path })` | Bot Framework messaging endpoint: RS256 bearer token from Bot Framework's key set, issuer, audience, `serviceUrl`, and tenant checked (`403`); `503` on refusal or past 10 s | Single-tenant Azure Bot: client secret or a token provider; `publicCloud` or your own `Cloud`; HMAC keys for button tokens; needs `Mac`, `Digest`, and `Signature`; the `HttpClient` must follow no redirects | `edit`, `delete`, `getThread`, `getUser`; buttons, modals, commands, `startThread`, `download` exist behind `unverified` flags; not yet run against a real tenant | 44,288-unit message budget (provisional); no files, reading, selects, or native stream; 6 elements per card; writes 1 s apart |
| `@effect/chat-telegram` | `TelegramChat.layer({ token, environment?, apiUrl?, unverified? })`, `layerWebhook`, `layerPolling` | Webhook checking the `X-Telegram-Bot-Api-Secret-Token` header in constant time (`401`), or `getUpdates` long polling — one or the other; register with `setWebhook`; `503` / retried so Telegram redelivers; `deliveryKey` for idempotency | Bot token; a 32–256 character secret token for the webhook; privacy mode hides plain mentions in groups | `edit`, `delete`, `replyTo`, `download`, `getThread`, `getUser`; files, buttons, commands behind `unverified`; no `ephemeral`, history, selects, modals, or reactions | 31,725 per rich message; writes 3 s apart; downloads up to 20 MB; button data 63 bytes; command answers within 15 s |
| `@effect/chat-whatsapp` | `WhatsAppChat.layer({ accessToken, phoneNumberId, messagingAccountId?, baseUrl? })`, `layerWebhook({ path, appSecret, verifyToken, onUpdate? })` | Cloud API webhook: `GET` subscription check against the verify token, `POST` checked with `X-Hub-Signature-256` and the app secret (`401`); `503` on refusal or past 10 s, and Meta redelivers the batch for up to 7 days | Access token with `whatsapp_business_messaging`; one business phone number per layer; needs `Mac` | `replyTo`, `files`, `download`, `getThread`, `opener`, `buttons`, `selects`; no edit, so streamed replies post part by part; groups unsupported | 4,096 UTF-16 units (1,024 beside a file or reply buttons); 1 file per post; one message per user every 6 s; 10 rows or 3 reply buttons; outside the 24-hour window only `sendTemplate` |

Platform notes that change what you write:

- **Unverified capabilities stay off by default.** Teams and Telegram build some features ahead of live checks; turning an `unverified` flag on advertises a capability nobody has confirmed against that platform.
- **Delivery keys.** Telegram and WhatsApp redeliver clicks as well as events. `TelegramChat.deliveryKey(raw, { botId })` and `WhatsAppChat.deliveryKey(click)` give a key to claim atomically before any side effect.
- **WhatsApp statuses.** Delivery `Status`, `UserIdChanged`, and `Alias` updates (the `WhatsAppUpdate` schemas) go to `onUpdate`; `Posted` means Meta accepted the message, not that it was delivered.
- **Reconciling an `uncertain` Slack post.** Stamp the post with `SlackChat.withPostOptions({ metadata })` (a plain `{ eventType, payload }`; `withPostOptions` also takes `author` and `blocks`, and `SlackChat.metadata(message)` reads a stamp back from a message), then after an `uncertain` failure call `slack.findPosts(thread, metadata, { after })` to see whether it landed. `fetchMessage` and `history` request `include_all_metadata`, and `slack.botId` lets custom-author posts read back as `isSelf`. A hand-written `SlackChat` service, such as a test fake, must now provide `botId` (`Effect.succeed(undefined)` when there is none) and `findPosts`.
- **Low-level clients.** `SlackWebApi`, `TelegramBotApi`, `WhatsAppGraphApi`, and `TeamsChat.call` send raw platform requests with the adapter's token and error mapping, for what `Chat` has no op for.
