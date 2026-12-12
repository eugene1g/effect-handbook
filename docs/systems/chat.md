# Chat Bots

`effect/chat` separates **accepting events** (`ChatHandler`), **answering interactions** (`ChatInteraction`) and **sending messages** (`Chat` at a `ChatThread` address). Use `ChatMarkdown` for splitting and streamed replies. Slack, Discord, Teams, Telegram and WhatsApp share a router, not a delivery guarantee or feature set. Check the [adapter table](#platform-adapters) before choosing a transport. `ChatTest` provides a fake adapter and conformance checks.

Every module in the family is `@stability unstable`.

**Not the same `Chat` as `effect/ai`.** [`effect/ai/Chat`](ai-language-models#chat) is LLM conversation state: a prompt history that each model turn extends. `effect/chat/Chat` is the outbound service of a chat-platform bot. They combine naturally — keep one AI `Chat` session per chat thread, keyed by `ChatThread.toString(thread)`, and stream its output into the thread with `ChatMarkdown.stream` (see [An LLM-backed bot](#an-llm-backed-bot)). Import one of them under an alias when a file needs both.

| Job | Reach for |
| --- | --- |
| React to messages, reactions, and stop clicks | `ChatHandler.layer` receiving `ChatEvent`s |
| Post, edit, delete, read history, open a thread | `Chat.Chat`, addressed by `ChatThread` |
| Buttons, selects, modals, slash commands | `ChatInteraction` definitions, `group(...).toLayer`, `ChatInteraction.layer` |
| Answer a command privately, or later | `ChatInteraction.respond` / `ChatInteraction.defer` + `Chat.followUp` |
| Split long Markdown or stream LLM deltas | `ChatMarkdown.post` / `ChatMarkdown.stream` (default 5 parts) |
| Recover from a platform failure | `ChatError` reasons and their `retry` value |
| Know what a platform can do before calling it | `Chat.descriptor(platform)` — `ChatAdapter.Descriptor` |
| Test a bot without a platform, or certify an adapter | `ChatTest.layer`, `ChatTest.conformance` |
| Keep LLM conversation memory | [`effect/ai/Chat`](ai-language-models#chat), not this family |

## A bot end to end

This Slack bot answers a mention with a button and edits the message on click. It demonstrates routing, not deployment authorization. A decoded button value says what was clicked, not who may approve it. Verify the actor, current state and operation id in application code before a real deployment.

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
  // On Slack's event route a refusal asks for redelivery.
  Effect.catchTag("ChatError", (error) =>
    error.retry === "retry" ? Effect.fail(new ChatHandler.NotAccepted()) : Effect.logWarning("reply failed", error))
))

// Clicks answer by return value within the adapter's deadline.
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
- **Two services, two jobs.** `ChatHandler` accepts events or refuses them with `NotAccepted`; the transport decides whether to redeliver. `ChatInteraction.Handler` answers clicks, submissions and commands by return value under an adapter-specific deadline. Leave out the interaction layer if you do not need it.
- **Do slow work after accepting.** Slack's Events API route returns `503` on refusal or after 2.5 seconds by default. An inline post like the one above may land before a timeout and be repeated on redelivery. In production, atomically claim the event and enqueue the work before returning success. Forking and returning loses work on a crash. Slack does not retry interactions like events.

## An LLM-backed bot

Run the worker serially per conversation, including the session lookup. This example assumes a single tenant and that every participant may see the same history. A channel address may be shared by many users; partition the session key by tenant, audience and thread as needed. For Slack native streaming the destination must be a **thread** and you need a recipient. Otherwise expect edits or, without edit support, one post per completed part.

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
  return { messageIds: result.parts.map((part) => part.messageId), stopped: result.stopped }
})
```

Provide `AiChat.Persistence` (`AiChat.layerPersisted({ storeId })` over persistence), a `LanguageModel`, and `Chat.Chat` plus `ChatAdapter.Registry` from `Chat.layer`. Failure and completion are separate at each boundary:

- `getOrCreate` has its own `PersistenceError | AiError` channel before anything is sent. Separate loads of the same key do not share a generation lock.
- `ChatMarkdownError<AiError>` distinguishes upstream failure from a platform or overflow failure and records confirmed and uncertain text. A successful post does not prove a complete model answer: the filter drops `error` parts and the `finish` part carrying usage. Observe those **before** filtering. [AI Chat](ai-language-models#chat) can auto-save partial output even on interruption; use your own transcript for complete-only history.
- A `StopRequested` event does not itself cancel a worker. Signal the matching worker and end its deltas with `Stream.interruptWhen` or `Stream.haltWhen` to get a `Result`. Track that signal separately: `stopped: true` reports a native stop, not every upstream termination. Interrupting the entire effect instead leaves only ids captured by `onPart`.

## Chat

`effect/chat/Chat` — unstable

The routed outbound service. `Chat.Chat` has the same ops as every adapter — `post`, `edit`, `delete`, `fetchMessage`, `history`, `download`, `startThread`, `getThread`, `opener`, `getUser`, `followUp` — plus `descriptor(platform)`, and routes each by the address's platform.

`getUser(platform, id, { in })` takes the platform first because a bare user id names none; `followUp` is routed by the deferred command's thread.

- **`post` never splits.** Markdown must fit `limits.messageLength` in the adapter's own unit, or the call fails `TooLarge`; use [`ChatMarkdown.post`](#chatmarkdown) for multipart text.
- **Posts suppress mention notifications and link previews by default.** Where supported, opt in with scoped adapter options such as `SlackChat.withPostOptions({ notify: { users: [...] } })`. Do not generalize the preview rule to edits or native streams. Command answers and follow-ups never mention anyone.
- **`edit` replaces the whole message**, so an edit without `actions` removes the message's buttons.
- **`history` is a lazy stream**: `{ direction: "backward" }` newest first, `"forward"` oldest first, `from` exclusive. When present, the oldest message is the opener, addressed to the parent. Use `opener` to read it without paging; a deleted or non-message root can give `None`.
- **`startThread(channel, messageId)` is get-or-create**: the only way from a message to the thread under it.
- **`download(thread, attachment, { maxBytes })` streams** and fails `TooLarge` as soon as more than `maxBytes` arrive. Attachments never carry a URL.
- **Every op exists everywhere.** A platform without the capability fails with reason `Unsupported` naming it; read `descriptor(platform)` first to branch without a failed call.
- **Retries.** `ChatAdapter.retrySafe` retries `retry` failures up to three times (`retryAfter`, otherwise exponential from 500 ms), never `uncertain` ones. `Chat.withoutRetries(effect)` disables this policy. `followUp` is not retried; multipart and native-stream recovery have separate rules.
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

Build addresses with the adapter's `thread(...)` helper. Slack, Teams, Telegram and WhatsApp expose `parts(thread)`; Discord uses the channel id directly. Do not infer conversation kind from the address: use `ChatEvent.MessageCreated.kind` or `Chat.getThread` where supported.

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

`ChatEvent.dedupeKey(event)` computes a string; it stores nothing. Messages use `message/{thread}/{id}` (Slack's `message` and `app_mention` share one), stops use `stop/{thread}/{id}`. Reactions use `reaction/{messageId}/{userId}/{emoji}/added` or `/removed`, **without a platform, thread or occurrence id**. Scope stored keys to the installation and conversation. If an add → remove → add sequence matters, do not suppress the second add forever.

## ChatMessage

`effect/chat/ChatMessage` — unstable

A message read from a platform has the same shape on events, `fetchMessage` and `history`: `id`, `thread` (the address it was posted to), `author` (`id`, best-effort `name`, `isBot`, `isSelf`), `text`, `mentions` (UTF-16 offsets into `text`, with `isSelf`), optional `replyTo`, `attachments`, `timestamp` and `raw`. Each attachment has an id and optional `name`, `contentType` and `size`, not a download URL. Enforce `maxBytes` when downloading even when a size is reported.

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
- **The deadline.** `ChatInteraction.handle(event, deadline)` returns `Late` when time runs out. Defaults differ: Slack 2.5 s, Discord 2 s, Teams 4 s, Telegram click 2.5 s / command 10 s. A late click's handler continues detached (a late `OpenModal` is dropped and reported through `Handler.refused`); a late submit or command is interrupted. Slack acknowledges a late click but returns `503` for a late submit or command. Return `defer` before starting slow command work.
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
  // Best effort only: a detached fiber can race the acknowledgment or die
  // with the process. Persist work that must survive a restart.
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

- **`ChatMarkdown.post(thread, markdown, options?)`** posts parts without editing. `files` and `actions` go with the last part or in their own message. Empty text posts nothing unless files or actions are present. `unattachedNote` retries without files only after `denied` with detail `file_refused`, not an uncertain write or every `TooLarge`.
- **`ChatMarkdown.stream(thread, deltas, options?)`** takes a `Stream<string>`. With `recipient` and `nativeStream` it tries native appends. Without them, or if the first start fails `Unsupported`, it posts and edits. Without `edit` (WhatsApp), nothing appears until a part fills or the reply ends. Add actions afterward by editing the last part where supported. Post files separately.
- **Recovery depends on the write.** A later full edit can replace an intermediate `retry` or `uncertain` edit. Three consecutive retryable native append failures or one uncertain append trigger a full rewrite and fallback to edits. Forced rollover on `TooLarge` can leave a native part's fence open. Interruption or upstream failure triggers a time-limited attempt to flush partial text; already posted messages remain.
- **Shared options:** `replyTo` (first part), `maxParts` (default 5), `overflow` (default `"fail"`, or `{ file: { name } }`), `minWriteInterval` (defaults to the adapter's), and `onPart`, which runs uninterruptibly for each created message. Keep that callback short.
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

`detail` is a platform code such as `channel_not_found`; `ChatError.fileRefused` (`"file_refused"`) and `ChatError.interactionExpired` (`"interaction_expired"`) are fixed details. The optional `cause` can contain URLs, ids and payloads. `toJSON` omits it, but that is not a guarantee for schema encoding or every logger. Log selected fields. Match reasons with `Effect.catchReason("ChatError", "NotFound", ...)`; `ChatError.isChatError` is the guard.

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

**Adapter conformance.** `ChatTest.conformance({ platform, thread, userPosts, parseMention, refuseFiles?, failNext?, interactions? })` returns Effects keyed by rule name. Run with a live `Clock` in a writable test channel. Most missing capabilities are checked by expecting `Unsupported`; `modalErrors` has no inverse rule. Hooks determine coverage: `failNext` enables retries, `refuseFiles` file refusal, `interactions` clicks and `interactions.command` command cases. A live outbound-only run does not prove interaction handling. `checkMessage`, `checkEvent` and `checkInteraction` check fixtures. Failures are `ChatTest.ConformanceFailure` (`rule`, `expected`, `actual`).

**Reach for it when** testing a bot's handlers without a platform, or certifying a third-party adapter.

## Platform adapters

Register the outbound adapter in the `ChatAdapter.Registry` from `Chat.layer`, then supply its inbound transport. Webhooks need `HttpRouter`; transport and crypto dependencies differ by platform. For Slack HMAC, for example, supply `NodeCrypto.layerMac` or `Mac.layerWebCrypto` with `SecureRandom.layerWebCrypto`. Discord needs dfx's `DiscordREST` as well as `HttpClient`.

All five export `thread`, `normalize` and `parseMention`. Slack, Discord and Telegram have a separate `normalizeInteraction`; WhatsApp's `normalize` includes clicks. Teams has no `withPostOptions`. Normalizing a payload in your own transport does not verify its origin.

| Package | Layers | Inbound transport and verification | Configuration and secrets | Default capabilities | Platform limits |
| --- | --- | --- | --- | --- | --- |
| `@effect/chat-slack` | `SlackChat.layer({ botToken, teamId })`, `layerWebhook`, `layerInteractivity` | Events API and separate Interactivity URL, both checking the `v0` HMAC signature within five minutes (`401`) and dropping other apps' payloads. Refused or late events get `503` for retry; interactions are not retried. Socket Mode through `normalize` / `SlackChat.interaction` | Bot token, `teamId`, signing secret, `appId`; needs `Mac`; one workspace per layer | Everything except `replyTo`, including `nativeStream` (with stop button), `modalErrors`, `commands`, `ephemeral` | 12,000 code points per message; 10 files, 1 GiB; writes 1 s apart, edits to one message 3 s apart; native stream 10 min; 25 elements, id + value 2,000; modal title 24; `followUp` within 30 min (up to 5) |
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
