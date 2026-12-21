import { hasVisibleText } from "@moyai/shared"
import { AgentChatHost, type AgentChatConfig, type ModelCatalog } from "../agentchat/host.js"
import type { AgentChatMessage, ConversationRef, RawRequest, RawResponse } from "../agentchat/types.js"
import type { Store } from "../db/store.js"
import type { SenderLogin, TurnNotice, WorkspaceReply, WorkspaceSessions } from "../workspace/messages.js"
import { workspaceOutput } from "../workspace/output.js"
import { readActivity } from "./activity.js"
import type { TeamsAdapter } from "./adapter.js"
import type { TeamsReferences } from "./references.js"

const typingEveryMs = 3_000
const typingForMs = 10 * 60_000

const notices: Partial<Record<Exclude<TurnNotice, object>, string>> = {
  failed: "Moyai hit an error on that request. Open the session in Moyai for details.",
  interrupted: "That request was stopped.",
  timeout: "This is taking longer than an hour. I'll keep working; check the session in Moyai for progress.",
  reply_unavailable: "I finished, but couldn't send my reply here. Open the session in Moyai to read it.",
}

/**
 * Microsoft Teams on AgentChat. A mention or DM starts or continues the
 * sender's session, the reply comes back in the same chat or reply chain,
 * and approvals link back to Moyai.
 */
export class TeamsChat extends AgentChatHost<TeamsAdapter> {
  private readonly publicUrl: string
  private readonly typing = new Map<string, ReturnType<typeof setInterval>>()
  private readonly openings = new Set<string>()

  constructor(
    adapter: TeamsAdapter,
    private readonly references: TeamsReferences,
    store: Store,
    config: AgentChatConfig,
    sessions: WorkspaceSessions,
    login?: SenderLogin,
    isActive?: (directoryId: string) => Promise<boolean>,
    listModels?: ModelCatalog,
  ) {
    super(adapter, store, config, sessions, login, isActive, listModels)
    this.publicUrl = config.publicUrl.replace(/\/+$/, "")
  }

  get installation() {
    return this.adapter.installation
  }

  /** Handles one Bot Framework POST. Work continues after the fast acknowledgement. */
  async receive(request: RawRequest): Promise<RawResponse> {
    if (!await this.adapter.verify(request)) return { status: 401, body: { error: "Unauthorized" } }
    const activity = readActivity(request.body)!
    const events = await this.adapter.parse(request)
    for (const event of events) {
      if (event.type === "ignored") continue
      if (activity.serviceUrl) await this.references.remember(event.type === "message" ? event.message.ref : event.ref, activity.serviceUrl)
      if (event.type === "message") {
        const bot = activity.recipient?.name || this.adapter.displayName
        void this.dispatch(event.message, bot).catch(error => {
          console.warn("Teams message handling failed", { activityId: event.message.id, error: error instanceof Error ? error.message : "unknown" })
        })
      } else if (event.type === "install" && event.ref.direct) {
        void this.deliverReply(`teams:welcome:${event.ref.installation}:${event.ref.conversation}`, event.ref,
          "Hi, I'm Moyai. Send me `link` to connect your Moyai account, then message me to start a task.").catch(() => {})
      }
    }
    return this.adapter.ack()
  }

  private async dispatch(message: AgentChatMessage, bot: string) {
    const { ref } = message
    if (!ref.direct && message.intent === "reply" && !message.text) return
    const ts = (message.receivedAt / 1000).toFixed(6)
    const result = await this.messages.handle(ref.installation, {
      source: {
        kind: "teams", channel: ref.conversation, ts, senderId: message.sender.id, botUserId: bot,
        delivery: ref.direct ? "dm" : "thread",
        ...(ref.thread && { threadTs: ref.thread }),
        ...(message.intent === "reply" && { intent: "reply" }),
      },
      sender: { id: message.sender.id },
      message: { id: message.id, text: message.text, metadata: { ts } },
      conversation: { id: ref.thread ? `${ref.conversation}:${ref.thread}` : ref.conversation },
      signal: this.abort.signal,
      followUpOnly: message.intent === "reply",
      notifyTurn: (runId, notice) => this.notifyTurn(ref, runId, notice),
    }, ref.direct)
    if (result) await this.reply(`teams:reply:${ref.installation}:${message.id}`, ref, result)
  }

  private reply(key: string, ref: ConversationRef, reply: string | WorkspaceReply) {
    return this.deliverReply(key, ref, reply)
  }

  private async notifyTurn(ref: ConversationRef, runId: string, notice: TurnNotice | "started") {
    if (notice === "started") return this.startTyping(ref, runId)
    if (typeof notice === "object") {
      const run = await this.store.getRun(runId)
      const url = run ? `${this.publicUrl}/sessions/${encodeURIComponent(run.sessionId)}` : this.publicUrl
      await this.reply(`teams:turn:${runId}:approval:${notice.approvalId}`, ref, {
        text: "An action needs the session owner's approval in Moyai.",
        card: { kind: "link", url, text: "An action needs the session owner's approval in Moyai.", label: "Review in Moyai" },
      })
      return
    }
    if (notice === "message") return this.postOpening(ref, runId)
    this.stopTyping(runId)
    if (notice === "completed") return this.postFinal(ref, runId)
    const text = notices[notice]
    if (text) await this.reply(`teams:turn:${runId}:${notice}`, ref, text)
  }

  private async runOutput(runId: string, streaming: boolean) {
    const run = await this.store.getRun(runId)
    if (!run) return []
    const events = (await this.store.listEvents(run.sessionId)).filter(event => event.runId === runId)
    const first = events.find(event => event.kind === "tool_call" || event.kind === "assistant_segment")
    const messages = workspaceOutput(events, streaming).filter(message => typeof message.text === "string" && hasVisibleText(message.text))
    return { messages, startedWithTool: first?.kind === "tool_call" }
  }

  // The agent is asked to say what it will do before its first tool call. Post that line live.
  private async postOpening(ref: ConversationRef, runId: string) {
    if (this.openings.has(runId)) return
    const output = await this.runOutput(runId, true)
    if (Array.isArray(output) || output.startedWithTool) return
    const opening = output.messages[0]
    if (!opening || opening.final) return
    this.openings.add(runId)
    await this.reply(`teams:turn:${runId}:message:${opening.seq}:${opening.index ?? 0}`, ref, opening.text)
  }

  private async postFinal(ref: ConversationRef, runId: string) {
    const output = await this.runOutput(runId, false)
    this.openings.delete(runId)
    if (Array.isArray(output)) return
    const final = output.messages.find(message => message.final)
    if (!final) return
    await this.reply(`teams:turn:${runId}:message:${final.seq}:${final.index ?? 0}`, ref, final.text)
  }

  private startTyping(ref: ConversationRef, runId: string) {
    if (this.typing.has(runId)) return
    const started = Date.now()
    const tick = () => {
      if (this.abort.signal.aborted || Date.now() - started > typingForMs) return this.stopTyping(runId)
      this.adapter.setStatus(ref, "typing").catch(() => {})
    }
    tick()
    this.typing.set(runId, setInterval(tick, typingEveryMs).unref())
  }

  private stopTyping(runId: string) {
    clearInterval(this.typing.get(runId))
    this.typing.delete(runId)
  }

  /** In-flight Teams turns are watched in process; a restart drops their live reply (see PR notes). */
  async recover() {}

  override async close() {
    for (const runId of [...this.typing.keys()]) this.stopTyping(runId)
    await super.close()
  }
}
