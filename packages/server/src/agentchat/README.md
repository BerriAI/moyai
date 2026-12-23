# AgentChat

AgentChat is Moyai's chat layer. It lets people work with a Moyai agent from a
chat app (Slack and Microsoft Teams) the same way they do in the web app.

## Vision

One chat loop, many chat apps.

- **Write the hard parts once.** Linking accounts, starting sessions, queueing
  turns, showing progress, posting answers, approvals and safe retries are the
  same everywhere. They live in one base class and get fixed in one place.
- **A new chat app is a small, well-defined job.** You fill in a config and a
  handful of documented methods that translate between that app and Moyai's
  neutral types. You should not need to read the session engine to do it.
- **Surfaces stay native.** Each surface renders replies its own way (Block Kit,
  Adaptive Cards, Markdown) and writes its own reply rules for the agent.
- **No regressions for existing surfaces.** A surface can keep extra
  platform-only features (Slack's OAuth, steering, `!` commands) next to the shared
  loop. Those move into the base class only when a second surface needs them.

A chat app is called a **surface**. Each surface is one subclass of
`AgentChatSurface`.

## Architecture

```mermaid
flowchart TB
  subgraph Platforms
    SlackApp[Slack]
    TeamsApp[Microsoft Teams]
  end

  subgraph AgentChat["agentchat/ (shared)"]
    Routes["routes/agentchat.ts<br/>/hooks/:id/messages, linking"]
    Base["AgentChatSurface<br/>chat loop, delivery, storage"]
    Catalog["surfaces.ts<br/>definitions by ID"]
    Registry["registry.ts<br/>running surfaces"]
    Types["types.ts<br/>neutral messages, replies, cards"]
  end

  subgraph Surfaces
    Slack["slack/<br/>SlackWorkspace extends AgentChatSurface"]
    Teams["teams/<br/>TeamsChat extends AgentChatSurface"]
  end

  Engine["workspace/messages.ts<br/>WorkspaceMessages: links, sessions, turns"]
  Runtime["runtime/<br/>sessions and agent runs"]

  SlackApp <--> Slack
  TeamsApp <--> Routes
  Routes --> Teams
  Slack -- extends --> Base
  Teams -- extends --> Base
  Base --> Engine --> Runtime
  Registry --> Slack
  Registry --> Teams
  Catalog -. reply rules .-> Runtime
```

### Layers

| Layer | File | Owns |
| --- | --- | --- |
| Neutral types | `types.ts` | `ConversationRef`, `AgentChatMessage`, `AgentChatReply`, `AgentChatCard`, `InboundEvent` |
| Definition | `definition.ts` | `AgentChatDefinition`: ID, display name, capabilities, reply rules |
| Catalog | `surfaces.ts` | One definition per surface ID, read by the runtime for reply instructions |
| Base class | `surface.ts` | `AgentChatSurface`: the chat loop and the hooks a surface fills in |
| Delivery | `delivery.ts` | `deliverOnce`: posts at most once per key, across retries and restarts |
| Registry | `registry.ts` | The surfaces this server runs; starts and stops them |
| Routes | `routes/agentchat.ts` | Webhook and account-linking routes for every webhook surface |
| Session engine | `workspace/messages.ts` | Account links, conversation to session mapping, turns |

Dependencies point one way: a surface depends on `agentchat/`, and `agentchat/`
depends on the session engine. `agentchat/` never imports a surface class. The
only exception is `surfaces.ts`, which imports each surface's `definition.ts`.
Definitions have no runtime imports, so the runtime can read reply rules without
loading any surface.

## How a message flows

```mermaid
sequenceDiagram
  participant P as Chat app
  participant R as routes/agentchat.ts
  participant S as TeamsChat (subclass)
  participant B as AgentChatSurface (base)
  participant E as WorkspaceMessages

  P->>R: POST /hooks/:id/messages
  R->>B: receive(request)
  B->>S: verifyRequest(request)
  B->>S: parseRequest(request)
  S-->>B: InboundEvent[]
  B-->>P: ack(events), fast 200
  B->>E: handle(message)
  E-->>B: link instruction, or turn queued
  B->>S: showTyping(ref), every few seconds
  B->>S: sendReply(ref, opening line)
  B->>S: sendReply(ref, final answer)
```

The base class does every step except the ones it calls on the subclass.
Before each turn reply, including retries, it checks that the turn's owner is
still linked with the same account link, so `unlink` stops a running turn's
output.

When the owner sends a message to the same session from the web app,
`webMessage(session)` posts it in the conversation where the session started,
then reports the turn there the same way.

## How inheritance works

`AgentChatSurface` is an abstract class. A surface subclasses it and fills in
hooks. Members fall into four groups:

| Group | Members | Who writes it |
| --- | --- | --- |
| **Required hooks** (`abstract`) | `sendReply`, `isRejected` | Every surface |
| **Webhook hooks** | `installation`, `verifyRequest`, `parseRequest` | Surfaces that receive webhooks through the shared routes |
| **Optional hooks** | `editReply`, `showTyping`, `rejectionMessage`, `retryAfterMs`, `ack`, `welcome`, `recover`, `start`, `close` | Override only when the default is wrong for the platform |
| **Shared loop** | `receive`, `handleMessage`, `notifyTurn` | The base class. Do not override unless the platform truly differs |
| **Protected helpers** | `deliverReply`, `deliverOnce`, `rememberConversation`, `recallConversation`, `messages`, `store`, `box`, `abort`, `publicUrl` | The base class, for subclasses to call |

What each hook must do:

| Hook | Contract |
| --- | --- |
| `sendReply(ref, reply)` | Post `reply` into `ref`'s conversation and thread. Render `reply.card` natively when present, otherwise `reply.text`. Return the platform message ID. |
| `isRejected(error)` | Return true only when the platform definitely refused the send, so nothing was posted and a retry is safe. Timeouts, network errors and 5xx must return false, or a retry can post twice. |
| `installation` | The bot registration this surface serves. Used as the key for account links. A surface an admin configures at runtime overrides `currentInstallation()` instead, returning undefined while it isn't set up. |
| `verifyRequest(request)` | Check the platform's signature or token. Return false to answer 401. |
| `parseRequest(request)` | Turn a verified request into `InboundEvent`s: `message`, `install`, `uninstall` or `ignored`. Strip the bot's own mention from the text. Store anything needed to reply later with `rememberConversation`. |
| `editReply(receipt, reply)` | Replace a message the bot posted. |
| `showTyping(ref)` | Show a typing indicator. Called on a timer while a turn runs when `capabilities.threadStatus` is `"typing"`. |
| `isMember(ref, senderId)` | Whether that person can currently read a shared conversation. Checked before each reply to a web message. Without it, web messages are only shared in direct chats. |
| `rejectionMessage(error)` | Friendlier text for a rejected send, or undefined to rethrow the original error. |
| `retryAfterMs(error)` | How long the platform asked to wait before retrying a rejected send (for example a 429's `Retry-After`). The base class waits at least that long, up to a minute. |
| `ack(events)` | The HTTP response to the webhook. Defaults to `200 {}`. |
| `welcome()` | Text sent when the bot is added to a direct conversation. Return undefined to stay quiet. |
| `recover()` | Resume work a previous process left unfinished. Defaults to nothing. |

Always call `super.close()` when overriding `close()`.

## How it composes

A surface is three small pieces, wired in three places. Each piece has one job,
and the shared parts do not know which surface they serve.

1. **Definition** (`<surface>/definition.ts`): static data. Name, capabilities and
   reply rules. Listed in `surfaces.ts`.
2. **Surface class** (`<surface>/index.ts`): the hooks. Platform API calls,
   signature checks and parsing live here, or in pure helper files next to it.
3. **Neutral types**: the contract between the two halves. The base class only
   produces and consumes `AgentChatMessage`, `AgentChatReply` and `AgentChatCard`.

Shared pieces plug in by ID, not by type:

- `chatSurfaces` in `surfaces.ts` maps an ID to its definition.
- `AgentChatRegistry` holds the running instance.
- `registerAgentChatRoutes` serves routes for every registered surface with
  `receivesWebhooks`.
- `deliverOnce` takes the surface's rejection rule.
- `WorkspaceMessages` is given the surface's ID and name, so session sources,
  run initiators and storage keys carry the surface ID.

### Cards

The engine never builds platform layouts. It returns an `AgentChatCard`:

| Kind | Used for |
| --- | --- |
| `signIn` | "Sign in to Moyai again" prompts |
| `link` | A message with one button, such as "Review in Moyai" for approvals |
| `notice` | A plain highlighted message |
| `picker` | A choice list, such as a model picker |

Each surface renders cards in `sendReply`. A card always comes with fallback
`text`, so a surface that cannot render a card can still post something.
`AgentChatReply.blocks` carries a layout native to one surface, such as Slack
Block Kit built by a Slack command. Other surfaces ignore it.

### Storage

Everything is encrypted with the session secret and stored under keys that start
with the surface ID:

- `<id>:conversation:<installation>:<conversation>`: data from `rememberConversation`
- `<id>:reply:...` and `<id>:turn:...`: deliver-once receipts

## Adding a surface

1. **Add the ID** to `chatSurfaceIds` in `types.ts` and to `initiatorSource` in
   `packages/shared/src/sessions.ts`.
2. **Write the definition** in `<surface>/definition.ts` and list it in
   `surfaces.ts`. Typecheck fails until every ID has a definition.

   ```ts
   export const echoDefinition = defineChatSurface({
     id: "echo",
     displayName: "Echo",
     capabilities: { ephemeral: false, threadStatus: "typing", editMessages: false },
     replyStyle: ({ delivery }) => [
       "Echo renders plain Markdown.",
       delivery === "thread" ? "Everyone in this chat can read your replies." : "This is a private chat.",
     ],
   })
   ```

3. **Write the surface** in `<surface>/index.ts`:

   ```ts
   export class EchoChat extends AgentChatSurface {
     readonly installation: string

     constructor(settings: EchoSettings, store: Store, config: AgentChatConfig, sessions: WorkspaceSessions, deps?: AgentChatDeps) {
       super(echoDefinition, store, config, sessions, deps)
       this.installation = settings.botId
     }

     async verifyRequest(request: RawRequest) { /* check the signature */ }
     async parseRequest(request: RawRequest): Promise<InboundEvent[]> { /* platform JSON to InboundEvent[] */ }
     async sendReply(ref: ConversationRef, reply: AgentChatReply) { /* call the platform API */ }
     isRejected(error: unknown) { /* 4xx true, timeouts and 5xx false */ }
   }
   ```

4. **Add config** in `config.ts` (for example `ECHO_BOT_ID`), off unless set.
5. **Register it** in `index.ts`:

   ```ts
   if (config.databaseUrl && config.echo) chats.register(new EchoChat(config.echo, store, config, orchestrator, deps))
   ```

   The shared routes then serve `POST /hooks/echo/messages`,
   `GET /api/integrations/echo`, `POST /api/integrations/echo/link` and
   `POST /api/integrations/echo/sign-in`.
6. **Add it to the web app.** Register Echo under **Settings → Connections → Your accounts** and render
   `<ChatSurfaceAccess surface="echo" name="Echo" />` in `Connections.tsx`, following the Teams account view.
   Add `"echo"` to `CHAT_SIGN_IN_SURFACES` in
   `sessionRoute.ts` so its `#echo_sign_in=` button opens the sign-in page.
7. **Test it.** `teams/` is the reference webhook surface. `EchoSurface` in `agentchat.test.ts` is a complete surface in
   about 30 lines and runs through the real routes. Copy its pattern, and add
   end-to-end tests with a fake platform endpoint.

## Surfaces today

| Surface | Class | Intake | Notes |
| --- | --- | --- | --- |
| Slack | `slack/workspace.ts` `SlackWorkspace` | Its own routes in `routes/slack.ts` | Fills in `sendReply`, `editReply`, `isRejected`, `rejectionMessage`. Keeps OAuth installs, managed bot apps, interactions, teammate steering, `!` commands and native thread status. |
| Microsoft Teams | `teams/index.ts` `TeamsChat` | Shared routes | Fills in every webhook hook plus `editReply` and `showTyping`. `activity.ts` holds the Bot Framework format and Adaptive Cards, `auth.ts` the JWT checks and app token. Stores each conversation's regional service URL with `rememberConversation`. |

## What is not shared yet

These live in Slack only. Move one into the base class when a second surface
needs it, with Slack's tests as the guard:

- Teammate steering of someone else's session
- `!` commands (`!model`, `!harness`, `!goal`, ...)
- Interactive buttons and pickers that call back into Moyai
- File attachments
- Recovering in-flight turns after a restart
- Owner tools, goals and wakes in the runtime, which check `source.kind === "slack"`
