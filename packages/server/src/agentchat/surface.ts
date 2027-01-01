import { setTimeout as delay } from "node:timers/promises"
import { ATTACHMENT_PROMPT, hasVisibleText, type Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { stripTrailingSlashes } from "../gateway/url.js"
import type { HarnessPolicyConfig } from "../harness-policy.js"
import {
  SecretBox, WorkspaceAccessRevoked, WorkspaceMessages, type SenderLogin, type TurnNotice, type WorkspaceSessions,
} from "../workspace/messages.js"
import { repliesToDirections, workspaceOutput } from "../workspace/output.js"
import { deliverOnce, UnpublishedDeliveryError } from "./delivery.js"
import type {
  AgentChatMessage, AgentChatReceipt, AgentChatReply, ChatSurfaceId, ConversationRef, InboundEvent,
  RawRequest, RawResponse,
} from "./types.js"
import type { AgentChatDefinition } from "./definition.js"

export { defineChatSurface, type AgentChatDefinition, type ReplyContext } from "./definition.js"

export type AgentChatConfig = Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel"> & HarnessPolicyConfig
export type ModelCatalog = (userId: string, revision?: string, options?: { includeAutoRouterLabels?: boolean }) =>
  Promise<readonly { id: string }[]>

export interface AgentChatDeps {
  login?: SenderLogin
  isActive?: (directoryId: string) => Promise<boolean>
  listModels?: ModelCatalog
}

export interface WebMessageShare {
  onQueued(tx: Store, runId: string, seq: number): Promise<void>
  publish(runId: string): void
}

const typingEveryMs = 3_000
const typingForMs = 10 * 60_000
/** The longest platform-requested wait honored before retrying a rejected send. */
const maxRetryAfterMs = 60_000

const turnNotices: Partial<Record<Exclude<TurnNotice, object>, string>> = {
  failed: "Moyai hit an error on that request. Open the session in Moyai for details.",
  interrupted: "That request was stopped.",
  timeout: "This is taking longer than an hour. I'll keep working; check the session in Moyai for progress.",
  reply_unavailable: "I finished, but couldn't send my reply here. Open the session in Moyai to read it.",
}

/**
 * Base class for every AgentChat surface (Slack, Microsoft Teams, ...).
 *
 * The base class runs the chat loop: verify and parse a webhook, link the
 * sender, start or continue their session, show progress, post the agent's
 * opening line and final answer, link approvals back to Moyai, and deliver
 * each message at most once. A surface subclass only translates between its
 * platform and the neutral types in `types.ts` by filling in the hooks below.
 * See `agentchat/README.md` for a walkthrough.
 *
 * Required hooks: `sendReply`, `isRejected`.
 * Webhook surfaces also implement `installation`, `verifyRequest` and `parseRequest`;
 * the shared routes then serve `POST /hooks/<id>/messages` and account linking.
 * Optional hooks: `editReply`, `showTyping`, `rejectionMessage`, `ack`, `welcome`, `recover`.
 */
export abstract class AgentChatSurface {
  readonly messages: WorkspaceMessages
  protected readonly box: SecretBox
  protected readonly abort = new AbortController()
  protected readonly publicUrl: string
  /**
   * Waits between retries of a send the platform rejected. Each rejected attempt
   * releases its deliver-once claim before the wait, so the final answer, failure
   * notices and approval cards (which get no later notice) survive a transient
   * rejection, and a restart mid-wait leaves nothing stranded.
   */
  protected retryDelaysMs: readonly number[] = [1_000, 5_000]
  /** Web turns this process is already reporting. */
  private readonly following = new Set<string>()
  private readonly typing = new Map<string, ReturnType<typeof setInterval>>()
  /** The owner's account link when each watched turn was queued, so output stops if they unlink. */
  protected readonly owners = new Map<string, { senderId: string; linkId: string; /** The turn came from the web app. */ web?: boolean }>()

  constructor(
    readonly definition: AgentChatDefinition,
    protected readonly store: Store,
    config: AgentChatConfig,
    sessions: WorkspaceSessions,
    deps: AgentChatDeps = {},
  ) {
    this.box = new SecretBox(config.sessionSecret)
    this.publicUrl = stripTrailingSlashes(config.publicUrl)
    this.messages = new WorkspaceMessages({ id: definition.id, name: definition.displayName },
      store, config, sessions, deps.login, deps.isActive, deps.listModels)
  }

  get id(): ChatSurfaceId { return this.definition.id }
  get displayName() { return this.definition.displayName }
  get capabilities() { return this.definition.capabilities }

  // ---------------------------------------------------------------------------
  // Hooks a surface fills in
  // ---------------------------------------------------------------------------

  /** Required. Posts a reply into a conversation and returns its platform message ID. */
  abstract sendReply(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt>

  /**
   * Required. True when the platform definitely refused a send, so nothing was
   * posted and a retry is safe. Timeouts and server errors must return false.
   */
  abstract isRejected(error: unknown): boolean

  /** Optional. A friendlier message for a rejected send; undefined rethrows the original error. */
  rejectionMessage?(error: unknown): string | undefined

  /** Optional. How long the platform asked to wait before retrying a rejected send, such as a 429's Retry-After. */
  retryAfterMs?(error: unknown): number | undefined

  /** Optional. Replaces a message the bot posted earlier. */
  editReply?(receipt: AgentChatReceipt, reply: AgentChatReply): Promise<void>

  /** Optional. Shows a typing indicator; called every few seconds while a turn runs. */
  showTyping?(ref: ConversationRef): Promise<void>

  /**
   * Optional. Whether a person can currently read a shared conversation. Web turns have no
   * chat message showing the owner is there, so without this hook they only reach direct chats.
   */
  isMember?(ref: ConversationRef, senderId: string): Promise<boolean>

  /** Webhook surfaces: the one bot registration this surface serves. Used for account linking. */
  readonly installation?: string

  /** The bot registration serving requests now. Surfaces configured at runtime override this; undefined means not set up. */
  async currentInstallation(): Promise<string | undefined> {
    return this.installation
  }

  /** Optional. A link that opens the bot on the platform, shown next to account linking. */
  openUrl?(): Promise<string | undefined>

  /** Webhook surfaces: checks the request really came from the platform. */
  verifyRequest?(request: RawRequest): Promise<boolean>

  /** Webhook surfaces: turns a verified request into neutral events. May remember per-conversation data. */
  parseRequest?(request: RawRequest): Promise<InboundEvent[]>

  /** Optional. The HTTP answer to the platform once events are queued. */
  ack(_events: InboundEvent[]): RawResponse {
    return { status: 200, body: {} }
  }

  /** Optional. Sent when the bot is added to a direct conversation. */
  welcome(): string | undefined {
    return "Hi, I'm Moyai. Send me `link` to connect your Moyai account, then message me to start a task."
  }

  /** Optional. Resumes work a previous process left unfinished. */
  async recover(): Promise<void> {}

  start(): void {}

  async close() {
    this.abort.abort()
    for (const runId of [...this.typing.keys()]) this.stopTyping(runId)
  }

  // ---------------------------------------------------------------------------
  // Shared chat loop
  // ---------------------------------------------------------------------------

  get receivesWebhooks() {
    return !!(this.verifyRequest && this.parseRequest)
  }

  /** Handles one webhook POST. Turns keep running after the fast acknowledgement. */
  async receive(request: RawRequest): Promise<RawResponse> {
    if (!this.verifyRequest || !this.parseRequest) return { status: 404, body: { error: `${this.displayName} does not take webhooks.` } }
    if (!await this.verifyRequest(request)) return { status: 401, body: { error: "Unauthorized" } }
    const events = await this.parseRequest(request)
    for (const event of events) {
      if (event.type === "message") {
        void this.handleMessage(event.message).catch(error => {
          console.warn(`${this.displayName} message handling failed`, {
            messageId: event.message.id, error: error instanceof Error ? error.message : "unknown",
          })
        })
      } else if (event.type === "install" && event.ref.direct) {
        const text = this.welcome()
        if (text) {
          void this.deliverReply(`${this.id}:welcome:${event.ref.installation}:${event.ref.conversation}`, event.ref, text)
            .catch(() => {})
        }
      }
    }
    return this.ack(events)
  }

  /** Runs one neutral message through the session engine and posts the immediate answer, if any. */
  protected async handleMessage(message: AgentChatMessage) {
    const { ref } = message
    if (!ref.direct && message.intent === "reply" && !message.text) return
    const ts = (message.receivedAt / 1000).toFixed(6)
    const result = await this.messages.handle(ref.installation, {
      source: {
        kind: this.id, channel: ref.conversation, ts, senderId: message.sender.id,
        botUserId: message.botName ?? this.displayName,
        delivery: ref.direct ? "dm" : "thread",
        ...(ref.thread && { threadTs: ref.thread }),
        ...(message.intent === "reply" && { intent: "reply" }),
      },
      sender: { id: message.sender.id },
      message: { id: message.id, text: message.text, metadata: { ts } },
      conversation: { id: ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation },
      signal: this.abort.signal,
      followUpOnly: message.intent === "reply",
      onQueued: async (_tx, runId, _cursor, senderId, linkId) => { this.owners.set(runId, { senderId, linkId }) },
      notifyTurn: (runId, notice) => this.notifyTurn(ref, runId, notice),
    }, ref.direct)
    if (result) await this.deliverReply(`${this.id}:reply:${ref.installation}:${message.id}`, ref, result)
  }

  /**
   * Shares a message the owner sends from the web app in the conversation where the
   * session started, then posts the turn's output there as if it was sent from chat.
   * `onQueued` runs with the message's event, `publish` once that has committed.
   */
  async webMessage(session: Pick<Session, "id" | "userId" | "teamId">): Promise<WebMessageShare | undefined> {
    // Every web message asks, so a failure here must not block sending.
    const thread = await this.startedConversation(session).catch(() => {
      console.warn(`${this.displayName} conversation lookup failed; the web message stays in Moyai`)
      return undefined
    })
    if (!thread) return
    const { ref, ...owner } = thread
    let seq = 0
    return {
      onQueued: async (_tx, runId, cursor) => {
        seq = cursor
        this.owners.set(runId, { ...owner, web: true })
      },
      publish: runId => void this.shareWebMessage(ref, session.id, runId, seq)
        .catch(() => console.warn(`${this.displayName} could not share a web message`))
        .then(() => this.followWebTurn(session.id, runId, seq, notice => this.notifyTurn(ref, runId, notice))),
    }
  }

  /** Whether a web message sent now would be shared, for the composer's hint. */
  async sharesWebMessages(session: Pick<Session, "id" | "userId" | "teamId">) {
    const thread = await this.startedConversation(session)
    return !!thread && this.canRead(thread.ref, thread.senderId)
  }

  private async canRead(ref: ConversationRef, senderId: string) {
    return ref.direct || await this.isMember?.(ref, senderId) === true
  }

  /** The conversation this session is bound to, addressed by the last message it received from there. */
  private async startedConversation(session: Pick<Session, "id" | "userId" | "teamId">) {
    const installation = await this.currentInstallation()
    if (!installation) return
    const bindings = await this.messages.conversations(installation, { id: session.userId, teamId: session.teamId })
    const binding = bindings.find(item => item.sessionId === session.id)
    const sender = binding && await this.messages.storedLinkedSender(installation, session, binding.senderId)
    if (!sender) return
    const sources = (await this.store.listEvents(session.id)).map(event => event.payload.source as Record<string, string> | undefined)
    const source = sources.findLast(item => item?.kind === this.id
      && (item.threadTs ? `${item.channel}:${item.threadTs}` : item.channel) === binding.conversationId)
    if (!source) return
    const ref: ConversationRef = {
      surface: this.id, installation, conversation: source.channel, direct: source.delivery === "dm",
      ...(source.threadTs && { thread: source.threadTs }),
    }
    return { ref, senderId: sender.senderId, linkId: sender.linkId }
  }

  private async shareWebMessage(ref: ConversationRef, sessionId: string, runId: string, seq: number) {
    const { text, uploads } = (await this.store.listEvents(sessionId, seq - 1, 1, seq))[0]?.payload ?? {}
    // Attachments stay in Moyai. So does the text the composer fills in for a message with nothing else.
    if (typeof text !== "string" || !text.trim() || (uploads && text === ATTACHMENT_PROMPT)) return
    await this.deliverTurnReply(`${this.id}:turn:${runId}:web:${seq}`, ref, runId, `Sent from Moyai:\n\n${text.trim()}`)
  }

  /** Reports a web turn live. A follow-up steered into a turn already being reported joins it. */
  protected async followWebTurn(sessionId: string, runId: string, cursor: number,
    notify: (notice: TurnNotice | "started") => Promise<void>) {
    if (this.following.has(runId)) return
    this.following.add(runId)
    try {
      await this.messages.followTurn(sessionId, runId, cursor, this.abort.signal, (_, notice) => notify(notice))
    } catch {
      console.warn(`${this.displayName} delivery of a web turn failed`)
    } finally {
      this.following.delete(runId)
    }
  }

  /** Shows a turn's progress and output in the conversation it came from. */
  protected async notifyTurn(ref: ConversationRef, runId: string, notice: TurnNotice | "started") {
    if (notice === "started") return this.startTyping(ref, runId)
    if (typeof notice === "object") {
      const run = await this.store.getRun(runId)
      const url = run ? `${this.publicUrl}/sessions/${encodeURIComponent(run.sessionId)}` : this.publicUrl
      const text = "An action needs the session owner's approval in Moyai."
      await this.deliverTurnReply(`${this.id}:turn:${runId}:approval:${notice.approvalId}`, ref, runId,
        { text, card: { kind: "link", url, text, label: "Review in Moyai" } })
      return
    }
    if (notice === "message") return this.postOutput(ref, runId, false)
    this.stopTyping(runId)
    try {
      if (notice === "completed") return await this.postOutput(ref, runId, true)
      const text = turnNotices[notice]
      if (text) await this.deliverTurnReply(`${this.id}:turn:${runId}:${notice}`, ref, runId, text)
    } finally {
      this.owners.delete(runId)
    }
  }

  /**
   * Checked before a turn from this surface gets the owner's credentials. Throws
   * WorkspaceAccessRevoked unless the owner is still linked with the link the turn
   * was queued under, so a turn queued before `unlink` cannot start with personal tools.
   */
  async turnAccess(session: Session, source: unknown) {
    const { senderId, ownerId, linkId } = (source && typeof source === "object" ? source : {}) as Record<string, unknown>
    const owner = typeof ownerId === "string" ? ownerId : senderId
    const installation = await this.currentInstallation().catch(() => undefined)
    const sender = installation && typeof owner === "string" && typeof linkId === "string"
      ? await this.messages.linkedSender(installation, { userId: session.userId, teamId: session.teamId }, owner)
        .catch(() => undefined)
      : undefined
    if (!sender || sender.linkId !== linkId) throw new WorkspaceAccessRevoked()
  }

  /**
   * Sends a turn's output only while the owner who queued it is still linked
   * with the same account link. Checked before every attempt, including retries,
   * so `unlink` stops the rest of a running turn's replies. A web turn also needs the
   * session to still hold the conversation and the owner to still be in it.
   */
  private deliverTurnReply(key: string, ref: ConversationRef, runId: string, reply: string | AgentChatReply) {
    return this.deliverReply(key, ref, reply, async () => {
      const owner = this.owners.get(runId)
      const run = owner && await this.store.getRun(runId)
      const session = run && await this.store.getSession(run.sessionId)
      const sender = session && await this.messages.linkedSender(ref.installation,
        { userId: session.userId, teamId: session.teamId }, owner.senderId)
      if (!owner || !session || sender?.linkId !== owner.linkId) throw new ReplyWithheld("The turn's owner is no longer linked.")
      if (!owner.web) return
      const conversationId = ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation
      if (!await this.messages.ownsConversation(ref.installation, owner.senderId, conversationId, session)
        || !await this.canRead(ref, owner.senderId)) {
        throw new ReplyWithheld("The turn's owner no longer shares this conversation.")
      }
    })
  }

  /**
   * Posts the turn's visible output: the opening line (when the agent spoke before
   * starting work), answers to directions steered into the running turn, and the
   * final answer once the turn completes. Every message has a stable key, so a
   * later notice retries anything a rejected send left behind and skips the rest.
   */
  private async postOutput(ref: ConversationRef, runId: string, completed: boolean) {
    const run = await this.store.getRun(runId)
    if (!run) return
    const events = (await this.store.listEvents(run.sessionId)).filter(event => event.runId === runId)
    const messages = workspaceOutput(events, !completed)
      .filter(message => typeof message.text === "string" && hasVisibleText(message.text))
    const replies = repliesToDirections(events)
    // Claude can look up tools before acknowledging the request. Once real work
    // starts before the agent speaks, there is no opening line to post.
    const first = events.find(event => (event.kind === "tool_call" && event.payload.name !== "ToolSearch")
      || event.kind === "assistant_segment"
      || (event.kind === "assistant_delta" && typeof event.payload.text === "string" && hasVisibleText(event.payload.text)))
    const opening = first?.kind !== "tool_call" ? messages[0] : undefined
    const outgoing = messages
      .filter(message => message === opening || replies.get(message.seq) === "answered" || (completed && message.final))
      .map(({ seq, index, text }) => ({ seq, key: `message:${seq}:${index ?? 0}`, text }))
    // Like Slack, a long tool wait is reported while the chat has no reply yet:
    // every wait before the first reply is posted, in order, ahead of that reply.
    // Once any reply has been sent (it has a delivery record), waits stay in Moyai.
    // Any reply with a delivery record means the chat has been answered.
    const replied = (await Promise.all(outgoing.map(({ key }) => this.store.getGatewayGrant(`${this.id}:turn:${runId}:${key}`))))
      .some(Boolean)
    if (!completed && !replied) {
      const firstReply = outgoing[0]?.seq ?? Infinity
      for (const event of events) {
        if (event.kind === "status" && event.payload.code === "long_wait" && typeof event.payload.message === "string"
          && event.seq < firstReply) {
          outgoing.push({ seq: event.seq, key: `status:${event.seq}`, text: event.payload.message })
        }
      }
      outgoing.sort((a, b) => a.seq - b.seq)
    }
    // One failed message must not hold back the rest, especially the final answer.
    let failure: unknown
    for (const { key, text } of outgoing) {
      await this.deliverTurnReply(`${this.id}:turn:${runId}:${key}`, ref, runId, text)
        .catch(error => { failure ??= error })
    }
    if (failure) throw failure
  }

  private startTyping(ref: ConversationRef, runId: string) {
    if (this.capabilities.threadStatus !== "typing" || !this.showTyping || this.typing.has(runId)) return
    const started = Date.now()
    const tick = () => {
      if (this.abort.signal.aborted || Date.now() - started > typingForMs) return this.stopTyping(runId)
      this.showTyping?.(ref).catch(() => {})
    }
    tick()
    this.typing.set(runId, setInterval(tick, typingEveryMs).unref())
  }

  private stopTyping(runId: string) {
    clearInterval(this.typing.get(runId))
    this.typing.delete(runId)
  }

  // ---------------------------------------------------------------------------
  // Helpers for subclasses
  // ---------------------------------------------------------------------------

  /** Posts at most once per key, using this surface's rule for retryable failures. */
  protected deliverOnce<R extends object>(key: string, payload: object, send: () => Promise<R>, beforeSend?: () => Promise<void>) {
    return deliverOnce({
      name: this.displayName,
      rejected: error => this.isRejected(error),
      rejection: error => this.rejectionMessage?.(error),
    }, this.store, this.box, key, payload, send, beforeSend)
  }

  /** Sends a reply through `sendReply`, at most once for this key. */
  protected async deliverReply(key: string, ref: ConversationRef, reply: string | AgentChatReply,
    beforeSend?: () => Promise<void>): Promise<AgentChatReceipt> {
    const value = typeof reply === "string" ? { text: reply } : reply
    for (let attempt = 0; ; attempt++) {
      let released = false
      try {
        return await this.deliverOnce(key, { ref, value }, () => this.sendReply(ref, value).catch(error => {
          // deliverOnce releases the claim for these, so a retry cannot post twice.
          released = error instanceof UnpublishedDeliveryError || this.isRejected(error)
          throw error
        }), beforeSend && (() => beforeSend().catch(error => {
          // Nothing was sent. A transient check failure is retried; a definite refusal is not.
          released = !(error instanceof ReplyWithheld)
          throw error
        })))
      } catch (error) {
        const wait = this.retryDelaysMs[attempt]
        if (!released || wait === undefined || this.abort.signal.aborted) throw error
        // Waits outside the claim: if the process stops here, the next attempt can still send.
        const asked = Math.min(this.retryAfterMs?.(error) ?? 0, maxRetryAfterMs)
        await delay(Math.max(wait, asked), undefined, { signal: this.abort.signal }).catch(() => { throw error })
      }
    }
  }

  private conversationKey(ref: Pick<ConversationRef, "installation" | "conversation">) {
    return `${this.id}:conversation:${ref.installation}:${ref.conversation}`
  }

  /** Stores small encrypted per-conversation data, such as where to send replies, across restarts and replicas. */
  protected async rememberConversation<T extends object>(ref: ConversationRef, data: T) {
    const key = this.conversationKey(ref)
    const same = (value: unknown) => JSON.stringify(value) === JSON.stringify(data)
    await this.store.updateGatewayGrant(key, async raw => same(this.box.open<T>(key, raw)) ? raw : this.box.seal(key, data))
  }

  /** Reads what `rememberConversation` stored. Always reads the store, so another replica's update is seen. */
  protected async recallConversation<T extends object>(ref: ConversationRef): Promise<T | undefined> {
    const key = this.conversationKey(ref)
    return this.box.open<T>(key, await this.store.getGatewayGrant(key)) ?? undefined
  }
}

/** The turn's owner unlinked, relinked or left the conversation after it was queued, so its output stays in Moyai. */
class ReplyWithheld extends Error {}
