import { randomBytes } from "node:crypto"
import { preferredHarness, type SessionEvent } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { SignInRequired, type GatewayLogin, type LoginRef } from "../gateway/login.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

export interface SlackIdentity {
  installation: string
  workspaceId: string
  botUserId: string
}

// AgentChat has already authenticated, routed and normalized this message.
export interface SlackContext {
  sender: { id: string }
  message: { id: string; text: string; metadata: Readonly<Record<string, unknown>> }
  conversation: { id: string }
  signal: AbortSignal
  reply(text: string): Promise<unknown>
}

type Sessions = Pick<SessionOrchestrator, "createSession" | "startTurn" | "subscribe">
interface SenderLink {
  code?: string
  expires?: number
  account?: LoginRef
  allowTools?: boolean
}

export class SlackMessages {
  constructor(
    private readonly store: Store,
    private readonly login: GatewayLogin,
    private readonly sessions: Sessions,
    private readonly defaultModel: string,
  ) {}

  // Codes travel only from the bot DM to an authenticated browser. Consume once
  // under the grant lock, binding the Slack sender to this login and team.
  async link(installation: string, code: string, userId: string, allowTools: boolean) {
    const [sender] = code.split(".")
    const key = `slack:sender:${installation}:${sender}`
    const { revision } = await this.login.account(userId)
    await this.store.updateGatewayGrant(key, async raw => {
      const pending = this.login.open<SenderLink>(key, raw)
      if (pending?.code !== code || !pending.expires || pending.expires <= Date.now()) {
        throw Object.assign(new Error("Invalid or expired code. Send link to the bot in a new DM."), { statusCode: 400 })
      }
      return this.login.seal(key, { account: { userId, revision }, allowTools })
    })
  }

  async handle(identity: SlackIdentity, context: SlackContext): Promise<string | undefined> {
    const { message, sender, signal } = context
    if (signal.aborted || message.metadata.team_id !== identity.workspaceId || !sender.id) return
    if (!await this.store.recordWebhookDelivery(`${identity.installation}:${message.id}`, "slack")) return
    const key = `slack:sender:${identity.installation}:${sender.id}`
    const direct = message.metadata.channel_type === "im"
    const prompt = message.text.trim()
    if (direct && prompt.toLowerCase() === "unlink") {
      await this.store.updateGatewayGrant(key, async () => null)
      return "Your Slack account is unlinked."
    }
    if (direct && prompt.toLowerCase() === "link") {
      const code = `${sender.id}.${randomBytes(16).toString("hex")}`
      await this.store.updateGatewayGrant(key, async () => this.login.seal(key, { code, expires: Date.now() + 300_000 }))
      return `Open ${this.login.publicUrl} → Integrations → Link Slack. Paste this private code within five minutes: \`${code}\``
    }
    const link = this.login.open<SenderLink>(key, await this.store.getGatewayGrant(key))
    const instruction = "Send me `link` in a direct message to connect your Moyai account."
    if (!link?.account) return instruction
    const { userId, revision } = link.account
    try {
      const account = await this.login.account(userId, revision)
      if (!prompt) return "Send a text prompt to start a task."
      const sessionKey = `slack:conversation:${identity.installation}:${sender.id}:${userId}:${context.conversation.id}`
      const original = await this.store.getGatewayGrant(sessionKey)
      const saved = this.login.open<{ id: string }>(sessionKey, original)
      let session = saved && await this.store.getSession(saved.id)
      if (!session) {
        session = await this.sessions.createSession({
          userId, teamId: account.user.teamId, title: `Slack · ${prompt.slice(0, 48)}`,
          harnessId: preferredHarness(this.defaultModel),
        })
        const reference = this.login.seal(sessionKey, { id: session.id })
        // Different Socket Mode replicas can receive the first two messages together.
        let won = false
        await this.store.updateGatewayGrant(sessionKey, async raw => {
          won = raw === original
          return won ? reference : raw
        })
        if (!won) {
          await this.store.deleteSession(session.id)
          return "Another message started this session. Please retry when it finishes."
        }
      }
      if (session.userId !== userId || session.teamId !== account.user.teamId || signal.aborted) return
      if (!["idle", "paused", "failed"].includes(session.status)) return "This session is busy. Check its progress or pending approvals in Moyai."
      const { run, deduplicated } = await this.sessions.startTurn({
        userId, sessionId: session.id, teamId: session.teamId, prompt, operationKey: message.id,
        interactive: direct && link.allowTools === true, loginRevision: revision,
      })
      if (deduplicated) return
      const answer = await this.waitForReply(context, session.id, run.id, session.latestEventSeq)
      const current = this.login.open<SenderLink>(key, await this.store.getGatewayGrant(key))
      if (current?.account?.revision === revision && !signal.aborted) {
        await this.login.account(userId, revision)
        return answer
      }
    } catch (error) {
      if (error instanceof SignInRequired) return instruction
      if (!signal.aborted) return "I couldn’t finish this task. Check the session in Moyai."
    }
  }

  private async waitForReply(context: SlackContext, sessionId: string, runId: string, cursor: number) {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(60 * 60 * 1000)])
    let last = cursor
    let finish: (text: string | undefined) => void
    const result = new Promise<string | undefined>(resolve => { finish = resolve })
    const abort = () => finish(undefined)
    const receive = (event: SessionEvent) => {
      if (event.runId !== runId || event.seq <= last || signal.aborted) return
      last = event.seq
      if (event.kind === "assistant_message") finish(String(event.payload.text || "Task completed."))
      if (event.kind === "error") finish("The task failed. Open the session in Moyai for details.")
      if (event.kind === "approval_request") {
        void context.reply(`Review the pending approval in your session at ${this.login.publicUrl}.`).catch(() => {})
      }
    }
    const unsubscribe = this.sessions.subscribe(sessionId, receive)
    signal.addEventListener("abort", abort)
    try {
      if (signal.aborted) return
      for (const event of await this.store.listEvents(sessionId, cursor)) receive(event)
      return await result
    } finally {
      unsubscribe()
      signal.removeEventListener("abort", abort)
    }
  }
}
