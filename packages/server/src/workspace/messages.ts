import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import { preferredHarness, type SessionEvent } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired, type GatewayLogin } from "../gateway/login.js"
import { SessionBusy, type SessionOrchestrator } from "../runtime/lifecycle.js"

export class WorkspaceError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

export class SecretBox {
  private readonly key: Buffer

  constructor(secret: string, salt = "moyai-workspace-v1") {
    this.key = Buffer.from(hkdfSync("sha256", secret, salt, "workspace", 32))
  }

  seal(purpose: string, value: object): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(Buffer.from(purpose))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  }

  open<T>(purpose: string, sealed?: string | null): T | null {
    if (!sealed) return null
    try {
      const data = Buffer.from(sealed, "base64url")
      if (data.length < 28) return null
      const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12))
      decipher.setAAD(Buffer.from(purpose))
      decipher.setAuthTag(data.subarray(12, 28))
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString()) as T
    } catch {
      return null
    }
  }
}

// The subset of AgentChat's normalized message context used by Moyai.
export interface WorkspaceContext {
  sender: { id: string }
  message: { id: string; text: string; metadata: Readonly<Record<string, unknown>> }
  conversation: { id: string }
  signal: AbortSignal
  reply(text: string): Promise<unknown>
}

export type WorkspaceSessions = Pick<SessionOrchestrator, "createSession" | "startTurn" | "watchEvents">
interface LinkedAccount {
  userId: string
  teamId: string | null
  revision?: string
}
interface SenderLink {
  code?: string
  expires?: number
  account?: LinkedAccount
  allowTools?: boolean
}

export class WorkspaceMessages {
  private readonly box: SecretBox
  private readonly publicUrl: string
  private readonly defaultModel: string

  constructor(
    private readonly channel: { id: string; name: string },
    private readonly store: Store,
    config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel">,
    private readonly sessions: WorkspaceSessions,
    private readonly login?: GatewayLogin,
  ) {
    this.box = new SecretBox(config.sessionSecret)
    this.publicUrl = stripTrailingSlashes(config.publicUrl)
    this.defaultModel = config.defaultModel
  }

  // Codes travel only from the bot DM to an authenticated browser. Consume once
  // under the grant lock, binding the sender to this user and team.
  async link(installation: string, code: string, user: Pick<AuthUser, "id" | "teamId">, allowTools: boolean) {
    const [sender] = code.split(".")
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    const account: LinkedAccount = this.login
      ? { userId: user.id, teamId: user.teamId, revision: (await this.login.account(user.id)).revision }
      : { userId: user.id, teamId: user.teamId }
    await this.store.updateGatewayGrant(key, async raw => {
      const pending = this.box.open<SenderLink>(key, raw)
      if (pending?.code !== code || !pending.expires || pending.expires <= Date.now()) {
        throw new WorkspaceError("Invalid or expired code. Send link to the bot in a new DM.")
      }
      return this.box.seal(key, { account, allowTools: Boolean(this.login && allowTools) })
    })
  }

  async handle(installation: string, context: WorkspaceContext, direct: boolean): Promise<string | undefined> {
    const { message, sender, signal } = context
    if (signal.aborted || !sender.id) return
    if (!await this.store.recordWebhookDelivery(`${installation}:${message.id}`, this.channel.id)) return
    const key = `${this.channel.id}:sender:${installation}:${sender.id}`
    const prompt = message.text.trim()
    if (direct && prompt.toLowerCase() === "unlink") {
      await this.store.updateGatewayGrant(key, async () => null)
      return `Your ${this.channel.name} account is unlinked.`
    }
    if (direct && prompt.toLowerCase() === "link") {
      const code = `${sender.id}.${randomBytes(16).toString("hex")}`
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<SenderLink>(key, raw)
        return this.box.seal(key, { ...current, code, expires: Date.now() + 300_000 })
      })
      return `Open ${this.publicUrl} → Integrations → Link ${this.channel.name}. Paste this private code within five minutes: \`${code}\``
    }
    const link = this.box.open<SenderLink>(key, await this.store.getGatewayGrant(key))
    const instruction = "Send me `link` in a direct message to connect your Moyai account."
    if (!link?.account) return instruction
    const { userId, teamId, revision } = link.account
    if (this.login && !revision) return instruction
    try {
      if (!prompt) return "Send a text prompt to start a task."
      const session = await this.sessions.createSession({
        userId, teamId: teamId ?? undefined, title: `${this.channel.name} · ${prompt.slice(0, 48)}`, harnessId: preferredHarness(this.defaultModel),
        conversation: {
          key: `${this.channel.id}:conversation:${installation}:${sender.id}:${userId}:${context.conversation.id}`,
          loginRevision: revision,
        },
      })
      if (signal.aborted) return
      if (["archived", "checkpointing", "waiting_approval"].includes(session.status)) throw new SessionBusy()
      const { run, deduplicated } = await this.sessions.startTurn({
        userId, sessionId: session.id, teamId: session.teamId, prompt, operationKey: message.id,
        interactive: Boolean(this.login && direct && link.allowTools === true), loginRevision: revision,
      })
      if (deduplicated) return
      const answer = await this.waitForReply(context, session.id, run.id, session.latestEventSeq)
      const current = this.box.open<SenderLink>(key, await this.store.getGatewayGrant(key))
      if (current?.account?.userId === userId && current.account.revision === revision && !signal.aborted) {
        if (this.login && !(await this.login.hasActiveGrant(userId, revision))) throw new SignInRequired()
        return answer
      }
    } catch (error) {
      if (error instanceof SignInRequired) return instruction
      if (error instanceof SessionBusy) return error.message
      if (!signal.aborted) return "I couldn’t finish this task. Check the session in Moyai."
    }
  }

  private async waitForReply(context: WorkspaceContext, sessionId: string, runId: string, cursor: number) {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(60 * 60 * 1000)])
    let finish: (text: string | undefined) => void
    const result = new Promise<string | undefined>(resolve => { finish = resolve })
    const abort = () => finish(context.signal.aborted ? undefined : "This task is taking longer than expected. Check its progress in Moyai.")
    const receive = (event: SessionEvent) => {
      if (event.runId !== runId || signal.aborted) return
      if (event.kind === "assistant_message") finish(String(event.payload.text || "Task completed."))
      if (event.kind === "error") finish("The task failed. Open the session in Moyai for details.")
      if (event.kind === "status" && event.payload.status === "interrupted") finish("The task was interrupted in Moyai.")
      if (event.kind === "approval_request") {
        void context.reply(`Review the pending approval in your session at ${this.publicUrl}.`).catch(() => {})
      }
    }
    const unsubscribe = this.sessions.watchEvents(sessionId, cursor, receive, () => {
      finish("I lost the connection to this task. Check its progress in Moyai.")
    })
    signal.addEventListener("abort", abort)
    try {
      if (signal.aborted) return
      return await result
    } finally {
      unsubscribe()
      signal.removeEventListener("abort", abort)
    }
  }
}

function stripTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1
  return end === url.length ? url : url.slice(0, end)
}
