import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { DEFAULT_HARNESSES, readableTitle, resolveSessionPreference, type InputFiles, type ReasoningEffort, type Session, type SessionEvent } from "@moyai/shared"
import type { AgentChatReply, ChatSurfaceId } from "../agentchat/types.js"
import type { AuthUser } from "../auth/auth.js"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired, type GatewayLogin } from "../gateway/login.js"
import { readModelPreference, readSessionPreference, rememberModel, resolveSessionDefaults } from "../session-defaults.js"
import { ProfileStore } from "../profiles.js"
import { readHarnessPolicy, type HarnessPolicyConfig } from "../harness-policy.js"
import { signInNotice } from "./sign-in-notice.js"
import { pullRequestApprovalId } from "../credentials/github.js"

/** Resolves the Moyai account behind a linked sender, whether it signs in with a password or through LiteLLM. */
export type SenderLogin = Pick<GatewayLogin, "account" | "hasActiveGrant">
  & Partial<Pick<GatewayLogin, "grantStatus" | "accountForSubject">>
import { SessionBusy, type AuthoredMessage, type SessionOrchestrator } from "../runtime/lifecycle.js"

export class WorkspaceError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

/** A queued input lost its authority. This is distinct from an optional tool being offline. */
export class WorkspaceAccessRevoked extends Error {
  constructor() { super("Workspace access is no longer available.") }
}

export const ownerSignIn = "The session owner needs to sign in to Moyai again."
export function invalidProfileLink(surface = "Slack") {
  return new WorkspaceError(`This ${surface} link is invalid or expired. Mention Moyai again for a new one.`)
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
export type TurnNotice = "message" | "completed" | "failed" | "interrupted" | "timeout" | "reply_unavailable" | {
  approvalId: string
  followUpSenderId?: string
}

function toolProgress({ name, details }: SessionEvent["payload"]) {
  const kind = details && typeof details === "object" && "kind" in details ? details.kind : undefined
  const tool = typeof name === "string" ? name.toLowerCase().split(/[^a-z0-9_]/, 1)[0] : ""
  if (kind === "execute" || /^(bash|shell|terminal|exec_command)$/.test(tool)) return "Running command…"
  if (kind === "edit" || /^(edit|write|apply_patch|multiedit)$/.test(tool)) return "Editing files…"
  if (/^(read|read_file|view)$/.test(tool)) return "Reading files…"
  if (/^(search|grep|glob|rg|ls|list_files)$/.test(tool)) return "Searching codebase…"
  return "Using tools…"
}

function statusProgress(payload: SessionEvent["payload"]) {
  // Fixed activity text only. Never forward the private sign-in notice.
  if (payload.code === "auth_required") return "is waiting for you to open Moyai…"
  if (payload.code === "auth_resumed") return "is continuing the task…"
  if (payload.code || payload.status === "interrupted" || typeof payload.message !== "string") return
  const text = payload.message.trim()
  // Status text is already redacted by the runner. Do not forward diagnostics,
  // serialized data, commands, or opaque identifiers into the Slack thread.
  if (text.length <= 60 && /^[\p{L}]{1,20}(?: [\p{L}]{1,20})*[.!…]?$/u.test(text)
    && !/\b(?:error|fail(?:ed|ure)?|could not|secret|token|password|credential|bearer)\b/i.test(text)) return text
}

export interface SenderProfile {
  senderId: string
  linkId: string
  account: LinkedAccount
  allowTools: boolean
  allowChannelTools: boolean
  allowOrganization: boolean
  policyId: string
}

/** A chat reply: fallback text plus an optional neutral card or surface-native layout. */
export type WorkspaceReply = AgentChatReply

export interface ConversationRoute {
  owner: SenderProfile
  source?: Record<string, string>
  configure?(session?: Session): Promise<string | WorkspaceReply | null | undefined>
  openingSettings?(defaultModel: string): Promise<Partial<Pick<Session, "harnessId" | "modelId" | "botId" | "blueprintId">> | string | undefined>
  /** Replies for a command that opens the conversation's session itself; no turn is started. */
  openingCommand?(session: Session): Promise<string | WorkspaceReply | null | undefined>
  allowed?(): Promise<boolean | "admission_blocked">
  beforeSubmit?(runId: string): Promise<() => Promise<void>>
}

// Rebuild this label from server-recorded identity on both live input and
// history replay. Never infer authority from the message's own wording.
export function workspaceDirection(source: Record<string, string>, text: string) {
  const { senderId, ownerId, kind } = source
  const label = kind[0].toUpperCase() + kind.slice(1) + (source.intent === "reply" ? " reply" : " message")
  if (kind === "slack" && source.delivery === "thread") text = `Message ts ${source.ts}\n${text}`
  if (!ownerId) return `${label} from ${senderId} (session owner)\n${text}`
  return `${label} from authorized teammate ${senderId}. The session owner is ${ownerId}.\n${text}`
}

// Keep channel file identities out of the public event payload. The web
// projection reads fresh, authorized references from the conversation.
export function workspaceInputs(source: unknown, box: SecretBox) {
  if (!source || typeof source !== "object" || !("inputs" in source) || typeof source.inputs !== "string") return
  return box.open<InputFiles>("workspace:inputs", source.inputs) ?? undefined
}

// Normalized workspace message context passed to Moyai.
export interface WorkspaceContext {
  sender: { id: string }
  message: {
    id: string
    text: string
    reference?: string
    inputs?: InputFiles
    files?: AuthoredMessage["files"]
    metadata: Readonly<Record<string, unknown>>
  }
  source?: Record<string, string>
  conversation: { id: string }
  resolveConversation?(owner: SenderProfile): Promise<string>
  onRouting?(scope: string, sessionId: string, created: boolean): void
  onSession?(sessionId: string, ownerId: string): Promise<void>
  signal: AbortSignal
  followUpOnly?: boolean
  route?(sender: SenderProfile): Promise<ConversationRoute | string | undefined>
  anonymousRoute?(): Promise<ConversationRoute | undefined>
  promptAnonymousLink?(): Promise<void>
  /** Why the session's next turn is certain to fail; the reply replaces the turn. */
  turnProblem?(owner: SenderProfile, session: Session): Promise<string | undefined>
  onRefused?(): void
  linkId?: string | null
  admitted?(): Promise<void>
  onDecision?(reason: "sender_unlinked" | "needs_sign_in" | "link_changed" | "duplicate_message" | "admission_expired"
    | "turn_queued" | "direction_injected" | "not_allowed_to_steer" | "inactive_conversation" | "access_revoked" | "shutdown" | "profile_refreshed" | "thread_muted",
    outcome: "ignored" | "deduped" | "notice_pending" | "notice_sent" | "admitted" | "handled",
    turn?: { runId?: string; sessionId: string }): undefined
  progress?(phase: WorkspaceProgress, detail?: string): void
  isCurrentInstallation?(): Promise<boolean>
  offerProfileLink?(): Promise<"linked" | boolean>
  /** Holds this message under a sign-in prompt, so it starts once the sender signs back in. */
  reserveSignIn?(nonce: string, expiresAt: number): Promise<boolean>
  profileLinkRefresh?: "unlinked" | "resumed"
  loadThreadContext?(): Promise<string | undefined>
  onQueued?(store: Store, runId: string, cursor: number, ownerId: string, linkId: string): Promise<void>
  notifyTurn?(runId: string, notice: TurnNotice | "started"): Promise<void>
}

export type WorkspaceSessions = Pick<SessionOrchestrator, "createSession" | "startTurn" | "watchEvents">
  & Partial<Pick<SessionOrchestrator, "steerTurn">>
interface LinkedAccount {
  userId: string
  teamId: string | null
  revision?: string
  /** The person's directory key, checked before each turn so disabled or removed people lose Slack access. Older links fall back to `userId`, which the directory also matches by recorded sign-in IDs. */
  directoryId?: string
}
export interface ProfileLink {
  nonce: string
  expiresAt: number
  latest?: { ts: string; messageId?: string }
}

interface SenderLink {
  linkId?: string
  code?: string
  expires?: number
  account?: LinkedAccount
  allowTools?: boolean
  allowChannelTools?: boolean
  /** Unset counts as allowed: organization steering is on unless the owner turns it off. */
  allowOrganization?: boolean
  policyId?: string
  profileLink?: ProfileLink
  /** Where Slack lets the sign-in prompt whose button was pressed last be rewritten. */
  signInPrompt?: { nonce: string; responseUrl: string }
}

// Carry over the steering choice only for the same Slack sender and Moyai
// account. New link IDs still invalidate per-thread grants and queued input.
function steeringPreference(previous: SenderLink, account: LinkedAccount) {
  return previous.account?.userId === account.userId && previous.account.teamId === account.teamId
    ? previous.allowOrganization : undefined
}

interface FollowUpQueue {
  waiters: Record<string, { timestamp: string; expiresAt: number }>
  admitting?: string
}

const seenTtlMs = 2 * 60 * 60 * 1000
const threadStartLeaseMs = 30_000
const followUpLeaseMs = 60_000
export const turnWaitMs = 60 * 60_000

export class WorkspaceMessages {
  private readonly box: SecretBox
  private readonly profiles: ProfileStore
  private readonly sessionSecret: string
  private readonly publicUrl: string
  private readonly defaultModel: string

  constructor(
    private readonly channel: { id: ChatSurfaceId; name: string },
    private readonly store: Store,
    private readonly config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel"> & HarnessPolicyConfig,
    private readonly sessions: WorkspaceSessions,
    private readonly login?: SenderLogin,
    private readonly isActive?: (directoryId: string) => Promise<boolean>,
    private readonly listModels?: (userId: string, revision?: string, options?: { includeAutoRouterLabels?: boolean }) => Promise<readonly { id: string }[]>,
    private readonly listEfforts?: (modelId: string, userId: string, revision?: string) => Promise<ReasoningEffort[] | undefined>,
  ) {
    this.sessionSecret = config.sessionSecret
    this.box = new SecretBox(config.sessionSecret)
    this.profiles = new ProfileStore(store, this.box)
    this.publicUrl = stripTrailingSlashes(config.publicUrl)
    this.defaultModel = config.defaultModel
  }

  // Codes travel only from the bot DM to an authenticated browser. Consume once
  // under the grant lock, binding the sender to this user and team.
  async link(
    installation: string, code: string, user: Pick<AuthUser, "id" | "teamId" | "subject">,
    allowTools: boolean, allowChannelTools = false,
  ) {
    assertWorkspaceEncryptionSecret(this.sessionSecret)
    const [sender] = code.split(".")
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    const account = await this.resolveAccount(user)
    let allowOrganization: boolean | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const pending = this.box.open<SenderLink>(key, raw)
      if (pending?.code !== code || !pending.expires || pending.expires <= Date.now()) {
        throw new WorkspaceError("Invalid or expired code. Send link to the bot in a new DM.")
      }
      allowOrganization = steeringPreference(pending, account)
      return this.box.seal(key, {
        account, linkId: randomUUID(), allowTools: Boolean(this.login && allowTools),
        allowChannelTools: Boolean(this.login && allowChannelTools), allowOrganization,
      })
    })
    return { allowOrganization: allowOrganization !== false, sender }
  }

  private sender(key: string, raw: string | null) {
    const link = this.box.open<SenderLink>(key, raw)
    // Old profile links predate link IDs. Preserve their ID while a new code is pending.
    if (link?.account && !link.linkId && raw) link.linkId = createHash("sha256").update(raw).digest("hex")
    return link
  }

  // Compare the stored link and policy under the same transaction as a steering
  // change. Avoid login renewal or other network calls while holding the lock.
  async profileUnchanged(tx: Store, installation: string, profile: SenderProfile) {
    const key = `${this.channel.id}:sender:${installation}:${profile.senderId}`
    let matches = false
    await tx.updateGatewayGrant(key, async raw => {
      const link = this.sender(key, raw)
      matches = link?.linkId === profile.linkId && (link.policyId ?? link.linkId) === profile.policyId
      return raw
    })
    return matches
  }

  async profileId(installation: string, senderId: string) {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    return this.sender(key, await this.store.getGatewayGrant(key))?.linkId ?? null
  }

  async profile(installation: string, senderId: string): Promise<SenderProfile | undefined> {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    return this.activeProfile(senderId, this.sender(key, await this.store.getGatewayGrant(key)))
  }

  private async activeProfile(senderId: string, link: SenderLink | null): Promise<SenderProfile | undefined> {
    const account = link?.account
    if (!account || !link.linkId || (this.login && !account.revision) || !await this.accountActive(account)) return
    let revision = account.revision
    if (this.login) {
      const { user, revision: current } = await this.login.account(account.userId, account.revision, "sender")
      if (user.id !== account.userId || user.teamId !== account.teamId) return
      revision = current
    }
    return {
      senderId, linkId: link.linkId, account: { ...account, revision }, allowTools: !!link.allowTools, allowChannelTools: !!link.allowChannelTools,
      allowOrganization: link.allowOrganization !== false, policyId: link.policyId ?? link.linkId,
    }
  }

  /**
   * Re-points a link at the same person's newest sign-in when the linked
   * account can no longer work, e.g. a sign-in under a different team created a
   * new team-scoped account and left the linked one parked. Only the subject
   * recorded at link time can heal; a working link is never moved.
   */
  private async healSenderLink(installation: string, senderId: string, link: SenderLink): Promise<SenderProfile | undefined> {
    const account = link.account
    if (!account || !link.linkId || !this.login?.accountForSubject) return
    const subject = account.directoryId
    if (!subject || subject === account.userId) return
    const healed = await this.login.accountForSubject(subject)
    if (!healed || healed.user.id === account.userId || healed.user.subject !== subject) return
    if (this.isActive && !(await this.isActive(subject))) return
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const next: LinkedAccount = {
      userId: healed.user.id, teamId: healed.user.teamId,
      revision: healed.senderRevision ?? healed.revision, directoryId: subject,
    }
    let updated = false
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.sender(key, raw)
      if (!current || current.linkId !== link.linkId) return raw
      // Another request may have moved it to this sign-in already.
      updated = current.account?.userId === next.userId
      if (updated || current.account?.userId !== account.userId) return raw
      updated = true
      return this.box.seal(key, { ...current, account: next })
    })
    if (!updated) return
    return {
      senderId, linkId: link.linkId, account: { ...next, revision: healed.revision },
      allowTools: !!link.allowTools, allowChannelTools: !!link.allowChannelTools,
      allowOrganization: link.allowOrganization !== false, policyId: link.policyId ?? link.linkId,
    }
  }

  /** The sign-in prompt, with why the linked account stopped working when that is known. */
  private async signInNotice(
    installation: string, senderId: string, context: Pick<WorkspaceContext, "message" | "reserveSignIn">,
  ): Promise<string | WorkspaceReply> {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const account = this.sender(key, await this.store.getGatewayGrant(key))?.account
    const status = account && this.login?.grantStatus
      ? await this.login.grantStatus(account.userId).catch(() => undefined) : undefined
    const linkId = await this.boundLinkId(installation, senderId)
    if (!linkId) return signInNotice(this.channel.name, this.publicUrl, status)
    const nonce = randomUUID()
    const expiresAt = Date.now() + 5 * 60_000
    const resuming = await context.reserveSignIn?.(nonce, expiresAt).catch(() => false) === true
    // The token identifies the prompt, never the person signing in. Only the
    // original sender's active account can acknowledge it after the browser returns.
    const token = this.box.seal(`${this.channel.id}:sign-in:${installation}`, {
      senderId, linkId, nonce, expiresAt, messageId: resuming ? context.message.id : undefined,
    })
    const link = `${this.publicUrl}/#${this.channel.id}_sign_in=${token}`
    const notice = (button?: boolean) => signInNotice(this.channel.name, this.publicUrl, status, link, resuming, button)
    return { text: notice(), card: { kind: "signIn", nonce, url: link, text: notice(true), label: "Sign in to Moyai" } }
  }

  async storedLinkedSender(installation: string, owner: { userId: string; teamId: string | null }, senderId?: string) {
    const prefix = `${this.channel.id}:sender:${installation}:`
    const rows = senderId
      ? [{ key: prefix + senderId, encrypted: await this.store.getGatewayGrant(prefix + senderId) }]
      : await this.store.listGatewayGrants(prefix)
    let match
    for (const { key, encrypted } of rows) {
      const link = this.sender(key, encrypted)
      const account = link?.account
      if (!account || !link?.linkId || account.userId !== owner.userId || account.teamId !== owner.teamId) continue
      if (this.login && !account.revision || !await this.accountActive(account)) continue
      if (match) return // A web request must never guess between two Slack identities.
      match = {
        senderId: key.slice(prefix.length), linkId: link.linkId, loginRevision: account.revision,
        allowTools: link.allowTools === true, allowChannelTools: link.allowChannelTools === true,
        allowOrganization: link.allowOrganization !== false,
      }
    }
    return match
  }

  async linkedSender(installation: string, owner: { userId: string; teamId: string | null }, senderId?: string) {
    const match = await this.storedLinkedSender(installation, owner, senderId)
    let linkedRevision: string | undefined
    if (match && this.login) {
      const { user, revision, senderRevision } = await this.login.account(owner.userId, match.loginRevision, "sender")
      if (user.id !== owner.userId || user.teamId !== owner.teamId) return
      match.loginRevision = revision
      linkedRevision = senderRevision
    }
    return match && { ...match, senderRevision: linkedRevision }
  }

  async setPreferences(installation: string, user: Pick<AuthUser, "id" | "teamId">,
    changes: { allowChannelTools?: boolean; allowOrganization?: boolean }) {
    const profile = await this.linkedSender(installation, { userId: user.id, teamId: user.teamId })
    if (!profile || (!this.login && changes.allowChannelTools)) throw new WorkspaceError("Link your Slack profile first.", 409)
    const key = `${this.channel.id}:sender:${installation}:${profile.senderId}`
    await this.store.updateGatewayGrant(key, async raw => {
      const link = this.sender(key, raw)
      if (link?.linkId !== profile.linkId) throw new WorkspaceError("Your Slack profile changed. Refresh and try again.", 409)
      if (changes.allowChannelTools !== undefined && changes.allowChannelTools !== !!link.allowChannelTools) {
        link.linkId = randomUUID()
        link.allowChannelTools = changes.allowChannelTools
      }
      if (changes.allowOrganization !== undefined && changes.allowOrganization !== (link.allowOrganization !== false)) {
        link.policyId = randomUUID()
        link.allowOrganization = changes.allowOrganization
      }
      return this.box.seal(key, link)
    })
  }

  async isLinked(installation: string, userId: string): Promise<boolean> {
    const prefix = `${this.channel.id}:sender:${installation}:`
    for (const { key, encrypted } of await this.store.listGatewayGrants(prefix)) {
      const account = this.box.open<SenderLink>(key, encrypted)?.account
      if (account?.userId !== userId || (this.login && !account.revision)) continue
      if (await this.accountActive(account, "binding")) return true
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

  /** The session this sender's conversation binding points at, if it is still theirs. */
  async conversationSession(installation: string, senderId: string, userId: string, conversationId: string) {
    const key = `${this.channel.id}:conversation:${installation}:${senderId}:${userId}:${conversationId}`
    const binding = this.box.open<{ id: string }>(key, await this.store.getGatewayGrant(key))
    const session = binding && await this.store.getSession(binding.id)
    if (!session || session.userId !== userId) return
    return session
  }

  async aliasConversation(installation: string, senderId: string, account: Pick<LinkedAccount, "userId" | "teamId">,
    source: string, alias: string, expectedSessionId: string) {
    const key = `${this.channel.id}:conversation:${installation}:${senderId}:${account.userId}:${alias}`
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (raw) return raw
      const sourceKey = `${this.channel.id}:conversation:${installation}:${senderId}:${account.userId}:${source}`
      const binding = this.box.open<{ id: string }>(sourceKey, await tx.getGatewayGrant(sourceKey))
      const session = binding?.id === expectedSessionId && await tx.getSession(binding.id)
      if (!session || session.userId !== account.userId || session.teamId !== account.teamId || session.status === "archived") return raw
      return this.box.seal(key, { id: session.id })
    })
  }

  /**
   * Bind a new conversation (no predecessor) or move one after an agent
   * switch. The compare-and-swap under the grant lock keeps a concurrent
   * rebind or a replayed command from moving the thread twice. A session
   * takes one conversation this way: the same transaction claims the
   * target session's slot and frees the source's, then runs onBound.
   */
  async rebindConversation(
    installation: string, senderId: string, userId: string, conversationId: string,
    fromSessionId: string | null, toSessionId: string, onBound?: (tx: Store) => Promise<void>,
  ) {
    const key = `${this.channel.id}:conversation:${installation}:${senderId}:${userId}:${conversationId}`
    const slot = (sessionId: string) => `${this.channel.id}:bound:${installation}:${senderId}:${userId}:${sessionId}`
    let rebound = false
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const binding = this.box.open<{ id: string; openingMessageId?: string }>(key, raw)
      if (raw ? binding?.id !== fromSessionId : fromSessionId !== null) return raw
      await tx.updateGatewayGrant(slot(toSessionId), async held => {
        rebound = !held
        return held ?? this.box.seal(slot(toSessionId), { conversationId })
      })
      if (!rebound) return raw
      // A DM thread can share its session with the main chat, which keeps its own claim.
      if (fromSessionId) await tx.updateGatewayGrant(slot(fromSessionId), async held =>
        this.box.open<{ conversationId: string }>(slot(fromSessionId), held)?.conversationId === conversationId ? null : held)
      await onBound?.(tx)
      return this.box.seal(key, { ...binding, id: toSessionId })
    })
    return rebound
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
    const account = await this.login?.account(user.id, undefined, "sender")
    return { userId: user.id, teamId: user.teamId, revision: account?.senderRevision ?? account?.revision, directoryId: user.subject ?? user.id }
  }

  private async accountActive(account: LinkedAccount, scope: "sender" | "binding" = "sender") {
    if (this.isActive && !(await this.isActive(account.directoryId ?? account.userId))) return false
    return !this.login || !account.revision || this.login.hasActiveGrant(account.userId, account.revision, scope)
  }

  private async boundLinkId(installation: string, senderId: string) {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const link = this.sender(key, await this.store.getGatewayGrant(key))
    const account = link?.account
    if (account && (!this.login || account.revision) && await this.accountActive(account, "binding")) return link.linkId
  }

  async hasProfileBinding(installation: string, senderId: string) {
    return Boolean(await this.boundLinkId(installation, senderId))
  }

  async confirmSignIn(
    installation: string, token: string, user: Pick<AuthUser, "id" | "teamId">,
    resume?: (tx: Store, messageId: string, nonce: string, linkId: string, afterCommit: (() => void)[]) => Promise<(() => void) | undefined>,
  ) {
    const pending = this.box.open<{ senderId: string; linkId: string; nonce: string; expiresAt: number; messageId?: string }>(
      `${this.channel.id}:sign-in:${installation}`, token,
    )
    if (!pending || pending.expiresAt <= Date.now()) throw invalidProfileLink(this.channel.name)
    // The same person may have signed back in under another team. Move the stopped
    // link to that sign-in first, as their next mention would. A working link never
    // moves. Whichever request moves it, the answer comes from the one read after.
    const key = `${this.channel.id}:sender:${installation}:${pending.senderId}`
    const link = this.sender(key, await this.store.getGatewayGrant(key))
    if (link && !await this.activeProfile(pending.senderId, link)) {
      await this.healSenderLink(installation, pending.senderId, link).catch(() => undefined)
    }
    const sender = await this.linkedSender(installation, { userId: user.id, teamId: user.teamId }, pending.senderId)
    if (!sender || sender.linkId !== pending.linkId) {
      throw new WorkspaceError(`Sign in with the Moyai account linked to your ${this.channel.name} profile, then reopen the link.`, 403)
    }
    const { senderId, linkId } = sender
    const receipt = `${this.channel.id}:sign-in:${pending.nonce}`
    let first = false
    let resuming = false
    let responseUrl: string | undefined
    let dispatch: (() => void) | undefined
    const afterCommit: (() => void)[] = []
    // One transaction: a failure leaves the held message for a retry, and the
    // delivery record is first-wins on every replica, so one prompt confirms once.
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const current = this.sender(key, raw)
      // A relink since the check above makes this prompt stale: its message must not start under another account.
      if (current?.linkId !== linkId) throw invalidProfileLink(this.channel.name)
      first = !await tx.hasWebhookDelivery(receipt)
      if (first && pending.messageId) dispatch = await resume?.(tx, pending.messageId, pending.nonce, linkId, afterCommit)
      if (first) await this.recordSignIn(tx, receipt, !!dispatch)
      resuming = !!dispatch || await tx.hasWebhookDelivery(`${receipt}:resumed`)
      if (current.signInPrompt?.nonce !== pending.nonce) return raw
      responseUrl = current.signInPrompt.responseUrl
      return this.box.seal(key, { ...current, signInPrompt: undefined })
    })
    for (const callback of afterCommit) callback()
    dispatch?.()
    return { senderId, first, resuming, responseUrl }
  }

  // A button press can arrive on another replica after the browser has already confirmed.
  private async recordSignIn(tx: Store, receipt: string, resumed: boolean) {
    await tx.recordWebhookDelivery(receipt, this.channel.id)
    if (resumed) await tx.recordWebhookDelivery(`${receipt}:resumed`, this.channel.id)
  }

  /**
   * Keeps where Slack lets a pressed sign-in prompt be rewritten. When that
   * sign-in is already confirmed, returns whether its message resumed instead.
   */
  async signInPressed(installation: string, senderId: string, nonce: string, responseUrl: string) {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const receipt = `${this.channel.id}:sign-in:${nonce}`
    let resumed: boolean | undefined
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const link = this.sender(key, raw)
      if (!link) return raw
      if (!await tx.hasWebhookDelivery(receipt)) return this.box.seal(key, { ...link, signInPrompt: { nonce, responseUrl } })
      resumed = await tx.hasWebhookDelivery(`${receipt}:resumed`)
      return raw
    })
    return resumed
  }

  async issueProfileLink(
    installation: string, sender: string, expiresAt: number,
    offer?: {
      ts: string
      messageId?: string
      onLinked(): void
      reserve(tx: Store, link: ProfileLink, afterCommit: (() => void)[]): Promise<boolean>
    },
  ) {
    assertWorkspaceEncryptionSecret(this.sessionSecret)
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    let pending: Pick<ProfileLink, "nonce" | "expiresAt"> | undefined
    const afterCommit: (() => void)[] = []
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const current = this.sender(key, raw)
      if (current?.account && (!this.login || current.account.revision) && await this.accountActive(current.account, "binding")) {
        offer?.onLinked()
        return raw
      }
      const link = current?.profileLink && current.profileLink.expiresAt > Date.now()
        ? current.profileLink : { nonce: randomBytes(24).toString("base64url"), expiresAt }
      // Commands also advance the timestamp so a slower, older task can't replace them.
      if (offer) {
        if (link.latest && Number(link.latest.ts) >= Number(offer.ts)) return raw
        if (!await offer.reserve(tx, link, afterCommit)) return raw
      }
      pending = { nonce: link.nonce, expiresAt: link.expiresAt }
      if (!offer && link === current?.profileLink) return raw
      const latest = offer && { ts: offer.ts, messageId: offer.messageId }
      return this.box.seal(key, { ...current, profileLink: { ...pending, latest } })
    })
    for (const callback of afterCommit) callback()
    return pending
  }

  async confirmProfileLink(
    installation: string, sender: string, nonce: string,
    user?: Pick<AuthUser, "id" | "teamId">,
    allowTools = false,
    resume?: (tx: Store, messageId: string, linkId: string, afterCommit: (() => void)[]) => Promise<(() => void) | undefined>,
  ) {
    const key = `${this.channel.id}:sender:${installation}:${sender}`
    const check = (raw: string | null) => {
      const previous = this.box.open<SenderLink>(key, raw)
      const pending = previous?.profileLink
      if (!previous || !pending || pending.nonce !== nonce || pending.expiresAt <= Date.now()) {
        throw invalidProfileLink()
      }
      return { previous, messageId: pending.latest?.messageId }
    }
    if (!user) {
      check(await this.store.getGatewayGrant(key))
      return
    }
    const account = await this.resolveAccount(user)
    const linkId = randomUUID()
    let dispatch: (() => void) | undefined
    let responseUrl: string | undefined
    const afterCommit: (() => void)[] = []
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      const { previous, messageId } = check(raw)
      if (messageId) dispatch = await resume?.(tx, messageId, linkId, afterCommit)
      if (previous.signInPrompt?.nonce === nonce) responseUrl = previous.signInPrompt.responseUrl
      await this.recordSignIn(tx, `${this.channel.id}:sign-in:${nonce}`, !!dispatch)
      const enabled = Boolean(this.login && allowTools)
      return this.box.seal(key, {
        account, linkId, allowTools: enabled, allowChannelTools: enabled,
        allowOrganization: steeringPreference(previous, account),
      })
    })
    for (const callback of afterCommit) callback()
    // The link and the recoverable ticket must be visible before dispatch reads either.
    dispatch?.()
    return { resuming: Boolean(dispatch), responseUrl }
  }

  private seenKey(installation: string) {
    return `${this.channel.id}:seen:${installation}`
  }

  private async hasSeen(installation: string, messageId: string): Promise<boolean> {
    const key = this.seenKey(installation)
    const cutoff = Date.now() - seenTtlMs
    const seen = this.box.open<Record<string, number>>(key, await this.store.getGatewayGrant(key)) ?? {}
    return (seen[messageId] ?? 0) > cutoff
  }

  private async markSeen(installation: string, messageId: string) {
    const key = this.seenKey(installation)
    const now = Date.now()
    const cutoff = now - seenTtlMs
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

  private async hasConversationRun(session: Session, operationKey: string) {
    const visited = new Set<string>()
    let current: Session | null = session
    while (current && current.userId === session.userId && current.teamId === session.teamId && !visited.has(current.id)) {
      if (await this.store.findRunByOperationKey(current.id, operationKey)) return true
      visited.add(current.id)
      current = current.linkedFromSessionId ? await this.store.getSession(current.linkedFromSessionId) : null
    }
    return false
  }

  private async updateThreadStarts(key: string, id: string, action: "start" | "renew" | "remove") {
    await this.store.updateGatewayGrant(key, async raw => {
      const starts = this.box.open<Record<string, number>>(key, raw) ?? {}
      const now = Date.now()
      const active = Object.fromEntries(Object.entries(starts).filter(([entry, expires]) => entry !== id && expires > now))
      if (action === "start" || (action === "renew" && starts[id] > now)) active[id] = now + threadStartLeaseMs
      return Object.keys(active).length ? this.box.seal(key, active) : null
    })
  }

  private async waitForThreadStart(
    key: string, signal: AbortSignal, progress: WorkspaceContext["progress"], renew: () => Promise<boolean>,
    before?: number,
  ) {
    const deadline = Date.now() + turnWaitMs
    let renewAt = Date.now() + threadStartLeaseMs / 3
    while (!signal.aborted && Date.now() < deadline) {
      const starts = this.box.open<Record<string, number>>(key, await this.store.getGatewayGrant(key))
      if (!starts || !Object.entries(starts).some(([id, expires]) =>
        expires > Date.now() && (before === undefined || Number(id.split(":")[0]) < before))) return true
      if (Date.now() >= renewAt) {
        if (!await renew()) return false
        renewAt = Date.now() + threadStartLeaseMs / 3
      }
      progress?.("queued")
      progress = undefined
      await delay(100, undefined, { signal }).catch(() => {})
    }
    if (!signal.aborted) throw new SessionBusy()
    return false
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

  private async canDeliver(installation: string, senderId: string, linkId: string, userId: string, revision?: string) {
    const key = `${this.channel.id}:sender:${installation}:${senderId}`
    const current = this.sender(key, await this.store.getGatewayGrant(key))
    if (current?.account?.userId !== userId || current.linkId !== linkId) return false
    if (!(await this.accountActive(current.account))) throw new SignInRequired("This Moyai account is disabled or was removed.")
    if (this.login && !(await this.login.hasActiveGrant(userId, revision))) throw new SignInRequired()
    return true
  }

  async handle(installation: string, context: WorkspaceContext, direct: boolean): Promise<string | WorkspaceReply | undefined> {
    const { message, sender, signal } = context
    if (signal.aborted || !sender.id) return
    const dedupe = () => this.store.recordWebhookDelivery(`${installation}:${message.id}`, this.channel.id)
    const key = `${this.channel.id}:sender:${installation}:${sender.id}`
    const prompt = message.text.trim()
    if (direct && prompt.toLowerCase() === "unlink") {
      let removed = false
      await this.store.updateGatewayGrant(key, async (raw, tx) => {
        if (context.linkId !== undefined && context.linkId !== (this.sender(key, raw)?.linkId ?? null)) return raw
        if (!await tx.recordWebhookDelivery(`${installation}:${message.id}`, this.channel.id)) return raw
        removed = true
        return null
      })
      if (removed) return `Your ${this.channel.name} account is unlinked.`
      return
    }
    if (direct && prompt.toLowerCase() === "link") {
      if (!await dedupe()) return
      const code = `${sender.id}.${randomBytes(16).toString("hex")}`
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.sender(key, raw)
        return this.box.seal(key, { ...current, code, expires: Date.now() + 300_000 })
      })
      return `Open ${this.publicUrl} → Integrations → Link ${this.channel.name}. Paste this private code within five minutes: \`${code}\``
    }
    const instruction = "Send me `link` in a direct message to connect your Moyai account."
    const signIn = () => this.signInNotice(installation, sender.id, context)
    // Follow-ups share a single admission queue, including directions from teammates.
    const threadStartKey = `${this.channel.id}:starting:${installation}:${context.conversation.id}`
    let conversationId = context.conversation.id
    let queueKey = `${this.channel.id}:follow-ups:${installation}:${conversationId}`
    let claim: string | undefined
    let waiter: string | undefined
    let startHeartbeat: ReturnType<typeof setInterval> | undefined
    const releaseAdmission = async () => {
      if (!waiter) return
      const id = waiter
      waiter = undefined
      await this.updateFollowUp(queueKey, id, "remove").catch(() => {})
    }
    const release = async () => {
      if (!claim) return
      clearInterval(startHeartbeat)
      const id = claim
      claim = undefined
      await this.updateThreadStarts(threadStartKey, id, "remove").catch(() => {})
    }
    const registerFollowUp = async () => {
      if (waiter || typeof message.metadata.ts !== "string") return
      waiter = randomUUID()
      await this.updateFollowUp(queueKey, waiter, { timestamp: message.metadata.ts })
    }
    let ownerId = sender.id
    try {
      if (context.followUpOnly) {
        const timestamp = message.metadata.ts
        if (!prompt || typeof timestamp !== "string") return
        waiter = randomBytes(16).toString("hex")
        await this.updateFollowUp(queueKey, waiter, { timestamp })
        const waiting = waiter
        const ready = await this.waitForThreadStart(threadStartKey, signal, context.progress, async () => {
          if (await context.isCurrentInstallation?.() === false) return false
          await this.updateFollowUp(queueKey, waiting, "pause")
          return true
        })
        if (signal.aborted) return context.onDecision?.("shutdown", "ignored")
        if (!ready || await context.isCurrentInstallation?.() === false) return
      } else if (!direct && prompt) {
        // Publish before reading the sender link so a reply on another replica can wait for admission.
        claim = `${message.metadata.ts ?? ""}:${randomBytes(16).toString("hex")}`
        await this.updateThreadStarts(threadStartKey, claim, "start")
        const starting = claim
        startHeartbeat = setInterval(async () => {
          if (signal.aborted || await context.isCurrentInstallation?.().catch(() => false) === false || claim !== starting) return
          await this.updateThreadStarts(threadStartKey, starting, "renew").catch(() => {})
        }, threadStartLeaseMs / 3).unref()
      }
      const link = this.sender(key, await this.store.getGatewayGrant(key))
      if (!context.profileLinkRefresh && context.linkId !== undefined && context.linkId !== (link?.linkId ?? null)) {
        return context.onDecision?.("link_changed", "ignored")
      }
      let author = await this.activeProfile(sender.id, link)
      if (!author && link?.account && link.linkId) {
        author = await this.healSenderLink(installation, sender.id, link).catch(() => undefined)
        if (author) context.onDecision?.("profile_refreshed", "handled")
      } else if (author && context.profileLinkRefresh && context.linkId !== (link?.linkId ?? null)) {
        context.onDecision?.("profile_refreshed", "handled")
      }
      const anonymous = !author && context.profileLinkRefresh !== "resumed"
        ? await context.anonymousRoute?.() : undefined
      if (!author && !anonymous) {
        if (context.followUpOnly || context.profileLinkRefresh === "resumed") return context.onDecision?.("sender_unlinked", "ignored")
        if (!await dedupe()) return context.onDecision?.("duplicate_message", "deduped")
        if (link?.account && await this.hasProfileBinding(installation, sender.id)) {
          context.onDecision?.("needs_sign_in", "notice_pending")
          return signIn()
        }
        if (context.offerProfileLink) {
          const offer = await context.offerProfileLink().catch(() => "failed" as const)
          if (offer === "linked") {
            author = await this.profile(installation, sender.id)
            if (!author) {
              context.onDecision?.("needs_sign_in", "notice_pending")
              return signIn()
            }
            context.onDecision?.("profile_refreshed", "handled")
          } else if (offer !== "failed") {
            return context.onDecision?.("sender_unlinked", offer ? "notice_sent" : "ignored")
          }
        }
        if (!author) {
          context.onDecision?.("sender_unlinked", "notice_pending")
          return instruction
        }
      }
      if (!author && !anonymous) return
      const route = anonymous ?? (author && (context.route ? await context.route(author) : { owner: author }))
      if (!route || typeof route === "string") return route
      const { owner } = route
      ownerId = owner.senderId
      const { userId, teamId, revision } = owner.account
      if (direct && context.resolveConversation) {
        conversationId = await context.resolveConversation(owner)
        queueKey = `${this.channel.id}:follow-ups:${installation}:${conversationId}`
      }
      const canDeliver = () => this.canDeliver(installation, owner.senderId, owner.linkId, userId, revision)
      const linkUnchanged = async () => await this.profileId(installation, owner.senderId) === owner.linkId
      const linkChanged = () => context.onDecision?.("link_changed", "ignored")
      const conversationKey = `${this.channel.id}:conversation:${installation}:${owner.senderId}:${userId}:${conversationId}`
      const readBinding = async () =>
        this.box.open<{ id: string; openingMessageId?: string }>(conversationKey, await this.store.getGatewayGrant(conversationKey))
      let binding = await readBinding()
      if (!binding && claim && route.configure) {
        const ready = await this.waitForThreadStart(threadStartKey, signal, context.progress,
          async () => await context.isCurrentInstallation?.() !== false, Number(message.metadata.ts))
        if (!ready) return
        binding = await readBinding()
      }
      const { onQueued } = context
      const existing = binding && await this.store.getSession(binding.id)
      if (existing && (existing.userId !== userId || existing.teamId !== teamId)) return
      if (existing) {
        await registerFollowUp()
        await release()
      } else if (route.configure) {
        if (signal.aborted) return
        if (!await canDeliver() || !await linkUnchanged()) return linkChanged()
        if (await context.isCurrentInstallation?.() === false) return
        const response = await route.configure()
        if (response !== undefined) return response ?? undefined
      }
      if ((context.followUpOnly || owner.senderId !== sender.id) && !existing) {
        return context.onDecision?.("inactive_conversation", "ignored")
      }
      if (!prompt) {
        if (context.followUpOnly || !await dedupe()) return
        return "Send a text prompt to start a task."
      }
      if (await this.hasSeen(installation, message.id)) return context.onDecision?.("duplicate_message", "deduped")
      if (existing && this.login && (await this.login.account(userId, revision)).user.teamId !== existing.teamId) return
      context.progress?.("queued")
      let session = existing
      let created = false
      let configure = existing && binding?.openingMessageId !== message.id ? route.configure : undefined
      if (!session) {
        context.progress?.("starting")
        const { disabled } = await readHarnessPolicy(this.store, { userId, teamId }, this.config)
        const person = owner.account.directoryId ?? userId
        const [base, picked, preference] = await Promise.all([
          resolveSessionDefaults(this.store, { defaultModel: this.defaultModel }, disabled),
          readModelPreference(this.store, person),
          readSessionPreference(this.store, person),
        ])
        const offered = (picked || preference) ? await this.listModels?.(userId, revision, { includeAutoRouterLabels: false }).catch(() => []) : undefined
        const defaults = picked && (!offered || offered.some(model => model.id === picked.modelId))
          ? { ...base, modelId: picked.modelId } : base
        const selection = await route.openingSettings?.(defaults.modelId)
        if (route.openingSettings) {
          if (signal.aborted) return
          if (!await canDeliver() || !await linkUnchanged()) return linkChanged()
          if (await context.isCurrentInstallation?.() === false) return
        }
        if (typeof selection === "string") return selection
        const personal = preference && !selection?.harnessId && !selection?.modelId && !selection?.botId && !selection?.blueprintId
          ? resolveSessionPreference(preference, base, id => !disabled.has(id) && DEFAULT_HARNESSES.some(harness => harness.id === id),
            offered ?? [], preference.kind === "profile" ? await this.profiles.all(userId) : undefined)
          : undefined
        // Opening with only a model named is the person's own pick; saved first so a retry completes both.
        if (selection?.modelId && !selection.harnessId && selection.modelId !== picked?.modelId) {
          await rememberModel(this.store, person, selection.modelId)
        }
        const resolvedModelId = selection?.modelId ?? personal?.modelId ?? defaults.modelId
        const preferredEffort = !selection?.botId && picked?.reasoningEffort && picked.modelId === resolvedModelId
          ? picked.reasoningEffort : undefined
        const efforts = preferredEffort
          ? await this.listEfforts?.(resolvedModelId, userId, revision).catch(() => undefined)
          : undefined
        const reasoningEffort = preferredEffort && (!this.listEfforts || efforts?.includes(preferredEffort))
          ? preferredEffort : undefined
        session = await this.sessions.createSession({
          userId, teamId: teamId ?? undefined, title: `${this.channel.name} · ${readableTitle(prompt, 48) || "New session"}`,
          ...defaults,
          ...personal,
          ...selection,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          conversation: {
            key: conversationKey,
            loginRevision: revision,
            openingMessageId: message.id,
          },
        })
        const saved = route.configure || context.onRouting ? await readBinding() : undefined
        created = saved?.openingMessageId === message.id
        if (route.configure && saved && !created) {
          configure = route.configure
          await registerFollowUp()
          await release()
        }
      }
      let threadContext: string | undefined
      context.onRouting?.(conversationId, session.id, created)
      await context.onSession?.(session.id, owner.senderId)
      // A retry after binding must repeat the setup reply, never submit the command as a task.
      if (!configure && route.openingCommand) return await route.openingCommand(session) ?? undefined
      // A receiver can exit after creating the conversation but before
      // enqueueing its first turn. Thread notifications may already exist.
      if (context.loadThreadContext && (!session.latestEventSeq
        || (session.writerEpoch === 0 && !(await this.store.listRuns(session.id)).length))) {
        threadContext = await context.loadThreadContext().catch(() => undefined)
        if (signal.aborted || await context.isCurrentInstallation?.() === false) return
        if (!await canDeliver()) return linkChanged()
        const current = await this.store.getSession(session.id)
        if (!current || current.userId !== userId || current.teamId !== session.teamId) return
        session = current
        if (session.latestEventSeq && (await this.store.listEvents(session.id)).some(e => e.kind === "user_message")) {
          threadContext = undefined
        }
      }
      const deadline = Date.now() + turnWaitMs
      let checked: { settings: string; problem?: string } | undefined
      let started: Awaited<ReturnType<WorkspaceSessions["startTurn"]>>
      for (;;) {
        if (signal.aborted) return context.onDecision?.("shutdown", "ignored")
        const admission = waiter ? await this.updateFollowUp(queueKey, waiter, "claim") : "admitted"
        if (signal.aborted) return context.onDecision?.("shutdown", "ignored")
        if (admission === "expired") return context.onDecision?.("admission_expired", "ignored")
        if (admission === "admitted") {
          const current = await this.conversationSession(installation, owner.senderId, userId, conversationId)
          if (!current || current.teamId !== teamId) return
          if (this.login && (await this.login.account(userId, revision)).user.teamId !== current.teamId) return
          if (current.id !== session.id) {
            threadContext = undefined
            context.onRouting?.(conversationId, current.id, false)
            await context.onSession?.(current.id, owner.senderId)
          }
          session = current
          if (await this.hasSeen(installation, message.id) || await this.hasConversationRun(session, message.id)) {
            return context.onDecision?.("duplicate_message", "deduped")
          }
          if (!configure && session.status === "archived") throw new SessionBusy()
          try {
            const allowed = await route.allowed?.()
            if (allowed === "admission_blocked") return
            if (allowed === false) return context.onDecision?.("not_allowed_to_steer", "ignored")
            if (!await linkUnchanged() || !await canDeliver()) return linkChanged()
            if (await context.isCurrentInstallation?.() === false || signal.aborted) return
            if (configure) {
              const id = waiter
              const heartbeat = id && setInterval(() => {
                void this.updateFollowUp(queueKey, id, "claim").catch(() => {})
                void context.isCurrentInstallation?.().catch(() => {})
              }, followUpLeaseMs / 3).unref()
              try {
                const response = await configure(session)
                if (response !== undefined) return response ?? undefined
                configure = undefined
              } finally {
                if (heartbeat) clearInterval(heartbeat)
              }
            }
            if (session.status === "waiting_approval" && context.notifyTurn) {
              const approvals = await this.store.listPendingApprovals([session.id])
              for (const approval of approvals) {
                await context.notifyTurn(approval.runId, { approvalId: approval.id, followUpSenderId: sender.id }).catch(() => {})
              }
            }
            if (session.status === "archived" || session.status === "checkpointing" || session.status === "waiting_approval") throw new SessionBusy()
            const source = context.source && { ...context.source, ...route.source, linkId: owner.linkId,
              ...(author && message.inputs && { inputs: this.box.seal("workspace:inputs", message.inputs) }) }
            const text = source && route.source ? workspaceDirection(source, prompt) : prompt
            const authored = source && { text: prompt, source, ...(message.files && { files: message.files }) }
            const turn = {
              userId, sessionId: session.id, teamId: session.teamId,
              initiator: { source: this.channel.id, userId: author?.account.userId ?? null },
              onQueued: onQueued ? (tx: Store, id: string, cursor: number) => onQueued(tx, id, cursor, owner.senderId, owner.linkId) : undefined,
              message: authored, userAuthored: !!authored,
              prompt: [author && threadContext, author && message.reference, text].filter(Boolean).join("\n\n"), operationKey: message.id,
              interactive: Boolean(this.login && (direct ? author?.allowTools : author?.allowChannelTools)),
              loginRevision: author?.account.revision,
            }
            if (author && existing && !session.botId && authored && !pullRequestApprovalId(prompt) && this.sessions.steerTurn) {
              const outcome = await this.sessions.steerTurn({
                ...turn, message: authored, beforeSubmit: route.beforeSubmit,
                initiatorUserId: turn.initiator.userId,
                prompt: route.source ? turn.prompt : workspaceDirection(authored.source, turn.prompt),
              })
              if (outcome === "injected") return context.onDecision?.("direction_injected", "admitted", { sessionId: session.id })
              if (outcome === "pending") throw new SessionBusy()
              if (outcome === "uncertain") return "I couldn’t confirm this direction. Check the session before sending it again."
            }
            // A message steered into a running turn above needs no new model or harness.
            // Loading the catalog takes time, so go around once more to repeat the access checks.
            const settings = JSON.stringify([session.id, session.harnessId, session.modelId])
            if (context.turnProblem && checked?.settings !== settings) {
              checked = { settings, problem: await context.turnProblem(owner, session) }
              continue
            }
            if (checked?.problem) {
              context.onRefused?.()
              return checked.problem
            }
            started = await this.sessions.startTurn(turn)
            if (anonymous) await context.promptAnonymousLink?.().catch(() => {})
            break
          } catch (error) {
            if (!waiter || !(error instanceof SessionBusy)) throw error
            await this.updateFollowUp(queueKey, waiter, "pause")
          }
        }
        if (Date.now() >= deadline) throw new SessionBusy()
        await delay(1000, undefined, { signal }).catch(() => {})
        if (signal.aborted || await context.isCurrentInstallation?.() === false) return
        if (!await canDeliver()) return linkChanged()
        const current = await this.store.getSession(session.id)
        if (!current || current.userId !== userId || current.teamId !== teamId) return
        if (this.login && (await this.login.account(userId, revision)).user.teamId !== current.teamId) return
        session = current
      }
      await releaseAdmission()
      await release()
      const { run, deduplicated } = started
      context.onDecision?.(deduplicated ? "duplicate_message" : "turn_queued", deduplicated ? "deduped" : "admitted",
        { runId: run.id, sessionId: session.id })
      await context.admitted?.()
      if (deduplicated) return
      if (!signal.aborted) await context.notifyTurn?.(run.id, "started").catch(() => {})
      await this.markSeen(installation, message.id).catch(() => {})
      const notice = await this.watchRun(context, session.id, run.id, session.latestEventSeq)
      if (notice && !signal.aborted) await context.notifyTurn?.(run.id, notice).catch(() => {})
    } catch (error) {
      if (error instanceof WatchError) return
      if (error instanceof WorkspaceAccessRevoked) return context.onDecision?.("access_revoked", "ignored")
      if (error instanceof SignInRequired) {
        if (context.followUpOnly || context.profileLinkRefresh === "resumed") return context.onDecision?.("needs_sign_in", "ignored")
        // A different person's expired sign-in must never hand the requester a sign-in link.
        if (ownerId !== sender.id && await this.profile(installation, sender.id).catch(error => !(error instanceof SignInRequired))) {
          context.onDecision?.("needs_sign_in", "notice_pending")
          return ownerSignIn
        }
        const linked = await this.hasProfileBinding(installation, sender.id)
        context.onDecision?.(linked ? "needs_sign_in" : "sender_unlinked", "notice_pending")
        return linked ? signIn() : instruction
      }
      if (error instanceof SessionBusy) return error.message
      // An inbox owns this event until admission succeeds. Let it retry
      // transient failures rather than acknowledging an unsaved turn.
      if (context.admitted && (!(error instanceof WorkspaceError) || error.statusCode >= 500)) throw error
      if (!signal.aborted) return "I couldn’t finish this task. Check the session in Moyai."
    } finally {
      await releaseAdmission()
      await release()
    }
  }

  private async watchRun(
    context: Pick<WorkspaceContext, "signal" | "notifyTurn" | "progress">,
    sessionId: string,
    runId: string,
    cursor: number,
  ) {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(turnWaitMs)])
    let finish: (notice: TurnNotice | undefined) => void
    let fail: (error: Error) => void
    const result = new Promise<TurnNotice | undefined>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    const abort = () => finish(context.signal.aborted ? undefined : "timeout")
    let replyUnavailable = false
    let pending = Promise.resolve()
    const notify = (notice: TurnNotice) => {
      pending = pending.then(async () => {
        if (!context.signal.aborted) await context.notifyTurn?.(runId, notice)
      }).catch(() => {})
    }
    const receive = (event: SessionEvent) => {
      if (event.runId !== runId || signal.aborted) return
      if (event.kind === "tool_call") context.progress?.("tool", toolProgress(event.payload))
      if (event.kind === "sandbox_allocated" || event.kind === "sandbox_resumed") context.progress?.("running", "Workspace ready…")
      if (event.kind === "assistant_delta") context.progress?.("running", "Writing response…")
      if (event.kind === "assistant_segment" || (event.kind === "status" && event.payload.code === "long_wait")) notify("message")
      if (event.kind === "status") {
        if (event.payload.code === "reply_unavailable") replyUnavailable = true
        const detail = statusProgress(event.payload)
        if (detail) context.progress?.("running", detail)
      }
      if (event.kind === "assistant_message") finish(replyUnavailable ? "reply_unavailable" : "completed")
      if (event.kind === "error") finish("failed")
      if (event.kind === "status" && event.payload.status === "interrupted") finish("interrupted")
      if (event.kind === "approval_request" && typeof event.payload.approvalId === "string") {
        notify({ approvalId: event.payload.approvalId })
      }
    }
    const unsubscribe = this.sessions.watchEvents(sessionId, cursor, receive, error => {
      fail(new WatchError(error instanceof Error ? error.message : String(error)))
    })
    signal.addEventListener("abort", abort)
    try {
      if (signal.aborted) return
      const notice = await result
      await pending
      return notice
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
