# AgentChat

AgentChat is Moyai's chat layer. Every chat platform (a *surface*) is one
subclass of `AgentChatSurface`. The base class runs the chat loop. The subclass
only translates between its platform and the neutral types in `types.ts`.

```
agentchat/
  definition.ts   AgentChatDefinition: id, name, capabilities, reply rules
  surface.ts      AgentChatSurface: the base class and its hooks
  surfaces.ts     The catalog: one definition per surface ID
  types.ts        Neutral types: ConversationRef, AgentChatMessage, AgentChatReply, AgentChatCard
  delivery.ts     Deliver-once ledger used by every surface
  registry.ts     The surfaces this server runs
routes/agentchat.ts   Shared webhook and account-linking routes

slack/            SlackWorkspace extends AgentChatSurface
teams/            TeamsChat extends AgentChatSurface
  definition.ts     name, capabilities, reply rules
  index.ts          the hooks: verify, parse, send, edit, typing, rejection rules
  activity.ts       Bot Framework wire format and Adaptive Cards (pure)
  auth.ts           Bot Framework JWT checks and the outbound app token
```

## What the base class does

- Webhook intake: verify, parse, acknowledge fast, then work in the background.
- Account linking (`link` in a DM, then the shared linking route) and the sign-in prompt.
- Starting or continuing the sender's session and queueing the turn.
- Showing progress, posting the agent's opening line and final answer, failure notices.
- Approval requests, which post a "Review in Moyai" card.
- Delivering each message at most once, even across retries and restarts.
- Encrypted per-conversation storage (`rememberConversation`, `recallConversation`).

## Adding a surface

1. **Add the ID** to `chatSurfaceIds` in `types.ts` (and to `initiatorSource` in
   `packages/shared/src/sessions.ts`).
2. **Write `<surface>/definition.ts`** with `defineChatSurface`: display name,
   capabilities and the platform's reply rules (markup, mentions). Then list it
   in `agentchat/surfaces.ts`. Typecheck fails until you do.
3. **Write `<surface>/index.ts`** with a class that extends `AgentChatSurface` and
   fills in the hooks:

   | Hook | Required | What it does |
   | --- | --- | --- |
   | `sendReply(ref, reply)` | yes | Post a reply and return its message ID. Render `reply.card` natively. |
   | `isRejected(error)` | yes | True only when the platform refused the send, so a retry is safe. |
   | `installation` | webhooks | The bot registration this surface serves. |
   | `verifyRequest(request)` | webhooks | Check the platform's signature or token. |
   | `parseRequest(request)` | webhooks | Turn the request into `InboundEvent`s. |
   | `editReply(receipt, reply)` | no | Replace a message the bot posted. |
   | `showTyping(ref)` | no | Typing indicator, when `capabilities.threadStatus` is `"typing"`. |
   | `rejectionMessage(error)` | no | Friendlier text for a rejected send. |
   | `ack(events)` | no | HTTP answer to the webhook. Defaults to `200 {}`. |
   | `welcome()` | no | Message when the bot is added to a DM. |
   | `recover()` | no | Resume work after a restart. |

4. **Register it** in `index.ts`: construct it when its config is present and call
   `chats.register(surface)`. The shared routes then serve:
   - `POST /hooks/<id>/messages`
   - `GET /api/integrations/<id>`
   - `POST /api/integrations/<id>/link`
   - `POST /api/integrations/<id>/sign-in`

`teams/` is the reference webhook surface. `EchoSurface` in `agentchat.test.ts`
is a complete working surface in about 30 lines.

## Slack

`SlackWorkspace` fills in `sendReply`, `editReply`, `isRejected` and
`rejectionMessage`. It keeps its own intake and routes, because Slack adds OAuth
installs, managed bot apps, interactions, teammate steering, `!` commands and
native thread status. Those can move into the base class when a second surface
needs them.
