import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { preferredHarness, type SessionEvent } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired, type GatewayLogin } from "../gateway/login.js"

/** Resolves the Moyai account behind a linked sender, whether it signs in with a password or through LiteLLM. */
export type SenderLogin = Pick<GatewayLogin, "account" | "hasActiveGrant">
import { SessionBusy, type SessionOrchestrator } from "../runtime/lifecycle.js"

export class WorkspaceError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

export function invalidProfileLink() {
  return new WorkspaceError("This Slack link is invalid or expired. Mention Moyai again for a new one.")
}

class WatchError extends Error {}

export function assertWorkspaceEncryptionSecret(secret: string) {
  if (!secret || secret === DEFAULT_SESSION_SECRET || secret.length < 32) {
    throw new WorkspaceError(
      "Set MOYAI_SESSION_SECRET to a random string of at least 32 characters before saving workspace credentials.",
      503,
    )
  }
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

export type WorkspaceProgress = "queued" | "starting" | "running" | "tool"

// Normalized workspace message context passed to Moyai.
export interface WorkspaceContext {
  sender: { id: string }
  message: { id: string; text: string; metadata: Readonly<Record<string, unknown>> }
  source?: Record<string, string>
  conversation: { id: string }
  onSession?(sessionId: string): Promise<void>
  signal: AbortSignal
  followUpOnly?: boolean
  progress?(phase: WorkspaceProgress): void
  isCurrentInstallation?(): Promise<boolean>
  offerProfileLink?(): Promise<void>
  loadThreadContext?(): Promise<string | undefined>
  reply(text: string, mirrored?: boolean): Promise<unknown>
}

export type WorkspaceSessions = Pick<SessionOrchestrator, "createSession" | "startTurn" | "watchEvents">
interface LinkedAccount {
  userId: string
  teamId: string | null
  revision?: string
  /** The person's directory key, checked before each turn so disabled or removed people lose Slack access. Older links fall back to `userId`, which the directory also matches by recorded sign-in IDs. */
  directoryId?: string
}
interface SenderLink {
  code?: string
  expires?: number
  account?: LinkedAccount
  allowTools?: boolean
  profileLink?: { nonce: string; expiresAt: number }
}

interface FollowUpQueue {
  waiters: Record<string, { timestamp: string; expiresAt: number }>
  admitting?: string
}

export interface PendingReply {
  runId: string
  sessionId: string
  cursor: number
  channel: string
  threadTs?: string
  senderId: string
  userId: string
  revision?: string
  createdAt: number
  claimedUntil?: number
}

const pendingReplyTtlMs = 2 * 60 * 60 * 1000
const pendingClaimLeaseMs = 60_000
const threadStartLeaseMs = 30_000
const followUpLeaseMs = 60_000
const turnWaitMs = 60 * 60_000

export class WorkspaceMessages {
  private readonly box: SecretBox
  private readonly sessionSecret: string
  private readonly publicUrl: string
  private readonly defaultModel: string
  private readonly watching = new Set<string>()

  constructor(
    private readonly channel: { id: string; name: string },
    private readonly store: Store,
    config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel">,
    private readonly sessions: WorkspaceSessions,
    private readonly login?: SenderLogin,
    private readonly isActive?: (directoryId: string) => Promise<boolean>,
  ) {
    this.sessionSecret = config.sessionSecret
    this.box = new SecretBox(config.sessionSecret)
    this.publicUrl = stripTrailingSlashes(config.publicUrl)
    this.defaultModel = config.defaultModel
  }

  // Codes travel only from the bot DM to an authenticated browser. Consume once
  // under the grant lock, binding the sender to this user and team.
  async link(installation: string, code: string, user: Pick<AuthUser, "id" | "teamId" | "subject">, allowTools: boolean) {
    assertWorkspaceEncryptionSecret(this.sessionSecret)
    const [sender] = code.split(".")
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    const account = await this.resolveAccount(user)
    await this.store.updateGatewayGrant(key, async raw => {
      const pending = this.box.open<SenderLink>(key, raw)
      if (pending?.code !== code || !pending.expires || pending.expires <= Date.now()) {
        throw new WorkspaceError("Invalid or expired code. Send link to the bot in a new DM.")
      }
      return this.box.seal(key, { account, allowTools: Boolean(this.login && allowTools) })
    })
  }

  async isLinked(installation: string, userId: string): Promise<boolean> {
    const prefix = `${this.channel.id}:sender:${installation}:`
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      const account = this.box.open<SenderLink>(key, encrypted)?.account
      if (account?.userId !== userId || (this.login && !account.revision)) continue
      if (await this.accountActive(account)) return true
    }
    return false
  }

  /** Existing conversation grants are authoritative, including sessions predating source metadata. */
  async conversations(installation: string, owner: Pick<AuthUser, "id" | "teamId">) {
    const result: Array<{ sessionId: string; senderId: string; conversationId: string }> = []
    const senders = `${this.channel.id}:sender:${installation}:`
    for (const { key, encrypted } of await this.store.listGatewayGrants(senders)) {
      const account = this.box.open<SenderLink>(key, encrypted)?.account
      if (account?.userId !== owner.id || account.teamId !== owner.teamId || (this.login && !account.revision)) continue
      if (!await this.accountActive(account)) continue
      const senderId = key.slice(senders.length)
      const prefix = `${this.channel.id}:conversation:${installation}:${senderId}:${owner.id}:`
      for (const grant of await this.store.listGatewayGrants(prefix)) {
        const binding = this.box.open<{ id: string }>(grant.key, grant.encrypted)
        if (binding) result.push({ sessionId: binding.id, senderId, conversationId: grant.key.slice(prefix.length) })
      }
    }
    return result
  }

  async ownsConversation(
    installation: string, senderId: string, conversationId: string,
    session: { id: string; userId: string; teamId: string | null },
  ) {
    const sender = `${this.channel.id}:sender:${installation}:${senderId}`
    const binding = `${this.channel.id}:conversation:${installation}:${senderId}:${session.userId}:${conversationId}`
    const [link, raw] = await Promise.all([this.store.getGatewayGrant(sender), this.store.getGatewayGrant(binding)])
    const account = this.box.open<SenderLink>(sender, link)?.account
    if (account?.userId !== session.userId || account.teamId !== session.teamId || (this.login && !account.revision)) return false
    return this.box.open<{ id: string }>(binding, raw)?.id === session.id && this.accountActive(account)
  }

  private async resolveAccount(user: Pick<AuthUser, "id" | "teamId" | "subject">): Promise<LinkedAccount> {
    const revision = this.login ? (await this.login.account(user.id)).revision : undefined
    return { userId: user.id, teamId: user.teamId, revision, directoryId: user.subject ?? user.id }
  }

  private async accountActive(account: LinkedAccount) {
    if (this.isActive && !(await this.isActive(account.directoryId ?? account.userId))) return false
    return !this.login || !account.revision || this.login.hasActiveGrant(account.userId, account.revision)
  }

  async issueProfileLink(installation: string, sender: string, expiresAt: number) {
    assertWorkspaceEncryptionSecret(this.sessionSecret)
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    let pending: NonNullable<SenderLink["profileLink"]> | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<SenderLink>(key, raw)
      if (current?.account && (!this.login || current.account.revision) && await this.accountActive(current.account)) return raw
      if (current?.profileLink && current.profileLink.expiresAt > Date.now()) {
        pending = current.profileLink
        return raw
      }
      pending = { nonce: randomBytes(24).toString("base64url"), expiresAt }
      return this.box.seal(key, { ...current, profileLink: pending })
    })
    return pending
  }

  async confirmProfileLink(
    installation: string, sender: string, nonce: string,
    user?: Pick<AuthUser, "id" | "teamId">,
  ) {
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    const check = (raw: string | null) => {
      const pending = this.box.open<SenderLink>(key, raw)?.profileLink
      if (!pending || pending.nonce !== nonce || pending.expiresAt <= Date.now()) {
        throw invalidProfileLink()
      }
    }
    if (!user) {
      check(await this.store.getGatewayGrant(key))
      return
    }
    const account = await this.resolveAccount(user)
    await this.store.updateGatewayGrant(key, async raw => {
      check(raw)
      return this.box.seal(key, { account, allowTools: false })
    })
  }

  private seenKey(installation: string) {
    return `${this.channel.id}:seen:${installation}`
  }

  private async hasSeen(installation: string, messageId: string): Promise<boolean> {
    const key = this.seenKey(installation)
    const cutoff = Date.now() - pendingReplyTtlMs
    const seen = this.box.open<Record<string, number>>(key, await this.store.getGatewayGrant(key)) ?? {}
    return (seen[messageId] ?? 0) > cutoff
  }

  private async markSeen(installation: string, messageId: string) {
    const key = this.seenKey(installation)
    const now = Date.now()
    const cutoff = now - pendingReplyTtlMs
    await this.store.updateGatewayGrant(key, async raw => {
      const prev = this.box.open<Record<string, number>>(key, raw) ?? {}
      const next: Record<string, number> = {}
      for (const [id, ts] of Object.entries(prev)) {
        if (ts > cutoff) next[id] = ts
      }
      next[messageId] = now
      return this.box.seal(key, next)
    })
  }

  private async updateThreadStarts(key: string, id: string, starting: boolean) {
    await this.store.updateGatewayGrant(key, async raw => {
      const starts = this.box.open<Record<string, number>>(key, raw) ?? {}
      const now = Date.now()
      const active = Object.fromEntries(Object.entries(starts).filter(([entry, expires]) => entry !== id && expires > now))
      if (starting) active[id] = now + threadStartLeaseMs
      return Object.keys(active).length ? this.box.seal(key, active) : null
    })
  }

  private async waitForThreadStart(key: string, signal: AbortSignal, progress?: WorkspaceContext["progress"]) {
    const deadline = Date.now() + threadStartLeaseMs
    while (!signal.aborted && Date.now() < deadline) {
      const starts = this.box.open<Record<string, number>>(key, await this.store.getGatewayGrant(key))
      if (!starts || Object.values(starts).every(expires => expires <= Date.now())) return
      progress?.("queued")
      progress = undefined
      await delay(100, undefined, { signal }).catch(() => {})
    }
  }

  private async updateFollowUp(
    key: string, id: string, action: { timestamp: string } | "claim" | "pause" | "remove",
  ) {
    let admission: "waiting" | "admitted" | "expired" = "expired"
    await this.store.updateGatewayGrant(key, async raw => {
      const previous = this.box.open<FollowUpQueue>(key, raw)
      const now = Date.now()
      const waiters = Object.fromEntries(Object.entries(previous?.waiters ?? {})
        .filter(([, waiter]) => waiter.expiresAt > now))
      let admitting = previous?.admitting && waiters[previous.admitting] ? previous.admitting : undefined
      if (typeof action !== "string") {
        const [seconds, fraction = ""] = action.timestamp.split(".")
        waiters[id] = { timestamp: `${seconds.padStart(16, "0")}.${fraction.padEnd(6, "0")}`, expiresAt: now + followUpLeaseMs }
      } else if (action === "remove") {
        delete waiters[id]
        if (admitting === id) admitting = undefined
      } else if (waiters[id]) {
        waiters[id].expiresAt = now + followUpLeaseMs
        if (action === "pause" && admitting === id) admitting = undefined
        if (action === "claim") {
          const timestamp = waiters[id].timestamp
          const earlier = Object.entries(waiters).some(([other, waiter]) =>
            waiter.timestamp < timestamp || (waiter.timestamp === timestamp && other < id))
          if (admitting === id || (!admitting && !earlier)) {
            admitting = id
            admission = "admitted"
          } else {
            admission = "waiting"
          }
        }
      }
      return Object.keys(waiters).length ? this.box.seal(key, { waiters, admitting }) : null
    })
    return admission
  }

  private pendingKey(installation: string) {
    return `${this.channel.id}:pending:${installation}`
  }

  private async savePending(installation: string, entry: PendingReply) {
    const key = this.pendingKey(installation)
    const cutoff = Date.now() - pendingReplyTtlMs
    await this.store.updateGatewayGrant(key, async raw => {
      const list = (this.box.open<PendingReply[]>(key, raw) ?? [])
        .filter(item => item.createdAt > cutoff && item.runId !== entry.runId)
      list.push(entry)
      return this.box.seal(key, list)
    })
  }

  private async clearPending(installation: string, runId: string) {
    const key = this.pendingKey(installation)
    const cutoff = Date.now() - pendingReplyTtlMs
    await this.store.updateGatewayGrant(key, async raw => {
      const list = (this.box.open<PendingReply[]>(key, raw) ?? [])
        .filter(item => item.createdAt > cutoff && item.runId !== runId)
      return list.length ? this.box.seal(key, list) : null
    })
  }

  private async claimPending(installation: string, runId: string): Promise<boolean> {
    const key = this.pendingKey(installation)
    const now = Date.now()
    const cutoff = now - pendingReplyTtlMs
    let claimed = false
    await this.store.updateGatewayGrant(key, async raw => {
      const list = (this.box.open<PendingReply[]>(key, raw) ?? [])
        .filter(item => item.createdAt > cutoff)
      const entry = list.find(item => item.runId === runId)
      if (!entry || (entry.claimedUntil && entry.claimedUntil > now)) return raw
      entry.claimedUntil = now + pendingClaimLeaseMs
      claimed = true
      return this.box.seal(key, list)
    })
    return claimed
  }

  private async releasePending(installation: string, runId: string) {
    const key = this.pendingKey(installation)
    const cutoff = Date.now() - pendingReplyTtlMs
    await this.store.updateGatewayGrant(key, async raw => {
      const list = (this.box.open<PendingReply[]>(key, raw) ?? [])
        .filter(item => item.createdAt > cutoff)
      const entry = list.find(item => item.runId === runId)
      if (!entry) return list.length ? this.box.seal(key, list) : null
      delete entry.claimedUntil
      return this.box.seal(key, list)
    })
  }

  private async canDeliver(installation: string, senderId: string, userId: string, revision?: string) {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const current = this.box.open<SenderLink>(key, await this.store.getGatewayGrant(key))
    if (current?.account?.userId !== userId || current.account.revision !== revision) return false
    if (!(await this.accountActive(current.account))) throw new SignInRequired("This Moyai account is disabled or was removed.")
    if (this.login && !(await this.login.hasActiveGrant(userId, revision))) throw new SignInRequired()
    return true
  }

  async resumePending(
    installation: string,
    deliver: (target: PendingReply, text: string, mirrored?: boolean) => Promise<void>,
    signal: AbortSignal,
  ) {
    const key = this.pendingKey(installation)
    const cutoff = Date.now() - pendingReplyTtlMs
    const entries = (this.box.open<PendingReply[]>(key, await this.store.getGatewayGrant(key)) ?? [])
      .filter(item => item.createdAt > cutoff)
    for (const entry of entries) {
      if (signal.aborted || this.watching.has(entry.runId)) continue
      this.watching.add(entry.runId)
      void (async () => {
        try {
          const answer = await this.waitForReply(
            installation,
            { signal, reply: text => deliver(entry, text) },
            entry.sessionId, entry.runId, entry.cursor,
          )
          if (signal.aborted) return
          if (answer && await this.canDeliver(installation, entry.senderId, entry.userId, entry.revision)) {
            if (!await this.claimPending(installation, entry.runId)) return
            try {
              await deliver(entry, answer.text, answer.mirrored)
            } catch (error) {
              await this.releasePending(installation, entry.runId).catch(() => {})
              throw error
            }
          }
          await this.clearPending(installation, entry.runId)
        } catch (error) {
          if (error instanceof SignInRequired) {
            await this.clearPending(installation, entry.runId).catch(() => {})
          }
        } finally {
          this.watching.delete(entry.runId)
        }
      })()
    }
  }

  async handle(installation: string, context: WorkspaceContext, direct: boolean): Promise<string | undefined> {
    const { message, sender, signal } = context
    if (signal.aborted || !sender.id) return
    const dedupe = () => this.store.recordWebhookDelivery(`${installation}:${message.id}`, this.channel.id)
    const key = `${this.channel.id}:sender:${installation}:${sender.id}`
    const prompt = message.text.trim()
    if (direct && prompt.toLowerCase() === "unlink") {
      if (!await dedupe()) return
      await this.store.updateGatewayGrant(key, async () => null)
      return `Your ${this.channel.name} account is unlinked.`
    }
    if (direct && prompt.toLowerCase() === "link") {
      if (!await dedupe()) return
      const code = `${sender.id}.${randomBytes(16).toString("hex")}`
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<SenderLink>(key, raw)
        return this.box.seal(key, { ...current, code, expires: Date.now() + 300_000 })
      })
      return `Open ${this.publicUrl} → Integrations → Link ${this.channel.name}. Paste this private code within five minutes: \`${code}\``
    }
    const instruction = "Send me `link` in a direct message to connect your Moyai account."
    const threadStartKey = `${this.channel.id}:starting:${installation}:${sender.id}:${context.conversation.id}`
    const queueKey = `${this.channel.id}:follow-ups:${installation}:${sender.id}:${context.conversation.id}`
    let claim: string | undefined
    let waiter: string | undefined
    const releaseAdmission = async () => {
      if (!waiter) return
      const id = waiter
      waiter = undefined
      await this.updateFollowUp(queueKey, id, "remove").catch(() => {})
    }
    const release = async () => {
      if (!claim) return
      const id = claim
      claim = undefined
      await this.updateThreadStarts(threadStartKey, id, false).catch(() => {})
    }
    try {
      if (context.followUpOnly) {
        const timestamp = message.metadata.ts
        if (!prompt || typeof timestamp !== "string") return
        waiter = randomBytes(16).toString("hex")
        await this.updateFollowUp(queueKey, waiter, { timestamp })
        await this.waitForThreadStart(threadStartKey, signal, context.progress)
        if (signal.aborted || await context.isCurrentInstallation?.() === false) return
      } else if (!direct && prompt) {
        // Publish before reading the sender link so a reply on another replica can wait for admission.
        claim = randomBytes(16).toString("hex")
        await this.updateThreadStarts(threadStartKey, claim, true)
      }
      if (!context.followUpOnly) context.progress?.("queued")
      const link = this.box.open<SenderLink>(key, await this.store.getGatewayGrant(key))
      if (!link?.account || (this.login && !link.account.revision) || !(await this.accountActive(link.account))) {
        if (context.followUpOnly || !await dedupe()) return
        if (context.offerProfileLink && await context.offerProfileLink().then(() => true, () => false)) return
        return instruction
      }
      const { userId, teamId, revision } = link.account
      const conversationKey = `${this.channel.id}:conversation:${installation}:${sender.id}:${userId}:${context.conversation.id}`
      const binding = context.followUpOnly
        ? this.box.open<{ id: string }>(conversationKey, await this.store.getGatewayGrant(conversationKey))
        : null
      const existing = binding && await this.store.getSession(binding.id)
      if (context.followUpOnly && (!existing || existing.userId !== userId || existing.teamId !== teamId)) return
      if (!prompt) {
        if (context.followUpOnly || !await dedupe()) return
        return "Send a text prompt to start a task."
      }
      if (await this.hasSeen(installation, message.id)) return
      if (existing && this.login && (await this.login.account(userId, revision)).user.teamId !== existing.teamId) return
      if (context.followUpOnly) context.progress?.("queued")
      if (!existing) context.progress?.("starting")
      let session = existing ?? await this.sessions.createSession({
        userId, teamId: teamId ?? undefined, title: `${this.channel.name} · ${prompt.slice(0, 48)}`, harnessId: preferredHarness(this.defaultModel),
        conversation: {
          key: conversationKey,
          loginRevision: revision,
        },
      })
      let threadContext: string | undefined
      await context.onSession?.(session.id)
      if (!existing && session.latestEventSeq === 0 && context.loadThreadContext) {
        threadContext = await context.loadThreadContext().catch(() => undefined)
        if (signal.aborted || await context.isCurrentInstallation?.() === false
          || !await this.canDeliver(installation, sender.id, userId, revision)) return
        const current = await this.store.getSession(session.id)
        if (!current || current.userId !== userId || current.teamId !== session.teamId) return
        session = current
        if (session.latestEventSeq && (await this.store.listEvents(session.id)).some(e => e.kind === "user_message")) {
          threadContext = undefined
        }
      }
      const deadline = Date.now() + turnWaitMs
      let started: Awaited<ReturnType<WorkspaceSessions["startTurn"]>>
      for (;;) {
        if (signal.aborted) return
        if (await this.store.findRunByOperationKey(session.id, message.id)) return
        if (session.status === "archived") throw new SessionBusy()
        const admission = waiter ? await this.updateFollowUp(queueKey, waiter, "claim") : "admitted"
        if (signal.aborted || admission === "expired") return
        if (admission === "admitted") {
          try {
            if (session.status === "checkpointing" || session.status === "waiting_approval") throw new SessionBusy()
            started = await this.sessions.startTurn({
              userId, sessionId: session.id, teamId: session.teamId,
              message: context.source && { text: prompt, source: context.source },
              prompt: threadContext ? `${prompt}\n\n${threadContext}` : prompt, operationKey: message.id,
              interactive: Boolean(this.login && direct && link.allowTools === true), loginRevision: revision,
            })
            break
          } catch (error) {
            if (!waiter || !(error instanceof SessionBusy)) throw error
            await this.updateFollowUp(queueKey, waiter, "pause")
          }
        }
        if (Date.now() >= deadline) throw new SessionBusy()
        await delay(1000, undefined, { signal }).catch(() => {})
        if (signal.aborted || await context.isCurrentInstallation?.() === false
          || !await this.canDeliver(installation, sender.id, userId, revision)) return
        const current = await this.store.getSession(session.id)
        if (!current || current.userId !== userId || current.teamId !== teamId) return
        if (this.login && (await this.login.account(userId, revision)).user.teamId !== current.teamId) return
        session = current
      }
      await releaseAdmission()
      await release()
      const { run, deduplicated } = started
      if (deduplicated) return
      await this.markSeen(installation, message.id).catch(() => {})
      const channel = typeof message.metadata.channel === "string"
        ? message.metadata.channel
        : context.conversation.id
      const threadTs = typeof message.metadata.thread_ts === "string"
        ? message.metadata.thread_ts
        : (typeof message.metadata.ts === "string" && !direct ? message.metadata.ts : undefined)
      const pendingSaved = await this.savePending(installation, {
        runId: run.id, sessionId: session.id, cursor: session.latestEventSeq,
        channel, threadTs, senderId: sender.id, userId, revision, createdAt: Date.now(),
      }).then(() => true, () => false)
      this.watching.add(run.id)
      let answer: { text: string; mirrored: boolean } | undefined
      try {
        answer = await this.waitForReply(installation, context, session.id, run.id, session.latestEventSeq)
      } finally {
        this.watching.delete(run.id)
      }
      if (signal.aborted) return
      const allowed = await this.canDeliver(installation, sender.id, userId, revision)
      if (allowed && answer) {
        if (pendingSaved) {
          try {
            if (!await this.claimPending(installation, run.id)) return
          } catch {
            return
          }
          try {
            await context.reply(answer.text, answer.mirrored)
          } catch {
            await this.releasePending(installation, run.id).catch(() => {})
            return
          }
          await this.clearPending(installation, run.id).catch(() => {})
          return
        }
        await context.reply(answer.text, answer.mirrored)
        return
      }
      if (pendingSaved) await this.clearPending(installation, run.id).catch(() => {})
    } catch (error) {
      if (error instanceof WatchError) return
      if (error instanceof SignInRequired) return context.followUpOnly ? undefined : instruction
      if (error instanceof SessionBusy) return error.message
      if (!signal.aborted) return "I couldn’t finish this task. Check the session in Moyai."
    } finally {
      await releaseAdmission()
      await release()
    }
  }

  private async waitForReply(
    installation: string,
    context: Pick<WorkspaceContext, "signal" | "reply" | "progress">,
    sessionId: string,
    runId: string,
    cursor: number,
  ) {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(turnWaitMs)])
    let finish: (text: string | undefined, mirrored?: boolean) => void
    let fail: (error: Error) => void
    const result = new Promise<{ text: string; mirrored: boolean } | undefined>((resolve, reject) => {
      finish = (text, mirrored = false) => resolve(text ? { text, mirrored } : undefined)
      fail = reject
    })
    const abort = () => finish(context.signal.aborted ? undefined : "This task is taking longer than expected. Check its progress in Moyai.")
    const receive = (event: SessionEvent) => {
      if (event.runId !== runId || signal.aborted) return
      if (event.kind === "tool_call") context.progress?.("tool")
      if (event.kind === "sandbox_allocated" || event.kind === "sandbox_resumed" ||
        event.kind === "tool_result" || event.kind === "assistant_delta") context.progress?.("running")
      if (event.kind === "assistant_message") finish(String(event.payload.text || "Task completed."), Boolean(event.payload.text))
      if (event.kind === "error") finish("The task failed. Open the session in Moyai for details.")
      if (event.kind === "status" && event.payload.status === "interrupted") finish("The task was interrupted in Moyai.")
      if (event.kind === "approval_request") {
        const approvalId = typeof event.payload.approvalId === "string" ? event.payload.approvalId : String(event.seq)
        void this.notifyApproval(installation, runId, approvalId, () =>
          context.reply(`Review the pending approval in your session at ${this.publicUrl}.`),
        ).catch(() => {})
      }
    }
    const unsubscribe = this.sessions.watchEvents(sessionId, cursor, receive, error => {
      fail(new WatchError(error instanceof Error ? error.message : String(error)))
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

  private async notifyApproval(installation: string, runId: string, approvalId: string, send: () => Promise<unknown>) {
    const key = `${this.channel.id}:approval:${installation}:${runId}:${approvalId}`
    const now = Date.now()
    let claimed = false
    await this.store.updateGatewayGrant(key, async raw => {
      const state = this.box.open<{ sent?: boolean; claimedUntil?: number }>(key, raw)
      if (state?.sent || (state?.claimedUntil && state.claimedUntil > now)) return raw
      claimed = true
      return this.box.seal(key, { claimedUntil: now + pendingClaimLeaseMs })
    })
    if (!claimed) return
    try {
      await send()
      await this.store.updateGatewayGrant(key, async () => this.box.seal(key, { sent: true }))
    } catch (error) {
      await this.store.updateGatewayGrant(key, async raw => {
        const state = this.box.open<{ sent?: boolean }>(key, raw)
        return state?.sent ? raw : null
      }).catch(() => {})
      throw error
    }
  }
}

function stripTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1
  return end === url.length ? url : url.slice(0, end)
}
