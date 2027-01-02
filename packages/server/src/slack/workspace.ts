import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { InstallProvider, type InstallURLOptions } from "@slack/oauth"
import { WebAPIPlatformError, type KnownBlock, type OAuthV2AccessArguments } from "@slack/web-api"
import { canSyncToSlack, hasVisibleText, slackBotScopes, slackEventsPath, slackInstallScopes, stripBotMention, type Run, type Session, type SlackProfileLinkPreview, type SlackStatus, type SlackSync, type SlackSyncRequest, type SlackThreadPage } from "@moyai/shared"
import { slackifyMarkdown } from "slackify-markdown"
import { visibleRoom } from "./access.js"
import { slackClient } from "./client.js"
import { definitelyRejected, deliverOnce, digestOf, slackDeliveryPolicy, type Receipt } from "./delivery.js"
import { dmSessionMetadata, dmSessionTag } from "./dm-metadata.js"
import { slackAccessErrors, SlackInstallationError } from "./errors.js"
import { canSyncTo, postSessionThread, postWebMessage, slackConversationId, slackDestinationUrl, syncChannels, unthreadedDM, webSyncKey, type WebSync } from "./sync.js"
import { ManagedApps, managedConversation } from "./managed.js"
import { firstNonEmpty, safeHttpsUrl, withSlackAuthorship, type SlackAuthorship } from "./avatar.js"
import { SlackNotices } from "./notices.js"
import { SlackInbox, invalidAdmissionDisposition, slackMessageId, slackRequestEvent, type Admission, type SlackRequest } from "./inbox.js"
import { SlackInteractions } from "./interactions.js"
import { changesSettings, parseSlackCommand, SlackSessionCommands, type SlackEffortCatalog, type SlackModelCatalog, type SlackWorkspaceSessions } from "./commands.js"
import { parseSlackClick, parseSlackSignInClick, parseSlackSuggestion, type SlackClick } from "./profiles.js"
import { ProfileStore } from "../profiles.js"
import { PostHogFeedback } from "../posthog-feedback.js"
import { SlackSteering } from "./steering.js"
import { slackApprovalPostResult, slackDecision, slackPostDelivered, slackRouting, type SlackEventTelemetry, type SlackReason } from "./telemetry.js"
import { checkMembership, replyPage, slackFiles, slackShares, SlackThreadEvents, slackThreadContext, textChanged, type SlackThread } from "./thread.js"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { HarnessPolicyConfig } from "../harness-policy.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, invalidProfileLink, WorkspaceAccessRevoked, WorkspaceError, type SenderProfile, type WorkspaceContext, type WorkspaceMessages, type WorkspaceProgress, type WorkspaceReply, type SenderLogin } from "../workspace/messages.js"
import { AgentChatSurface } from "../agentchat/surface.js"
import type { AgentChatReceipt, AgentChatReply, ConversationRef } from "../agentchat/types.js"
import { slackDefinition } from "./definition.js"
import { signInBlocks, slackBlocks } from "./cards.js"
import { postWithTables, slackTableBlocks } from "./tables.js"
import { botStore } from "../plugins/bots/store.js"

const settingsKey = "slack:workspace"
const oauthStateKey = "slack:oauth-state"
const oauthStateTtlMs = 10 * 60_000
const refreshBufferMs = 5 * 60_000
const profileLinkTtlMs = 5 * 60_000
const agentThreadIntentMs = 15 * 60_000
const statusRefreshMs = 60_000
const statusLeaseMs = 2 * statusRefreshMs
const statusUpdateMs = 1500
const progressText: Record<WorkspaceProgress, string> = {
  queued: "is getting ready…",
  starting: "is opening the workspace…",
  running: "is working…",
  tool: "is using tools…",
}
const statusPriority: Record<WorkspaceProgress, number> = { queued: 0, starting: 1, running: 2, tool: 3 }

export interface SlackAppCredentials {
  clientId: string
  clientSecret: string
  signingSecret: string
}

export interface SlackOAuthToken {
  botToken: string
  refreshToken?: string
  expiresIn?: number
}

export interface SlackBotIdentity {
  workspaceId: string
  workspace: string
  botUserId: string
  bot: string
}

export interface SlackSettings extends SlackAppCredentials, Partial<SlackBotIdentity> {
  installation: string
  revision: string
  botToken?: string
  refreshToken?: string
  tokenExpiresAt?: number
}

interface OAuthStatePayload {
  nonce: string
  userId: string
  revision: string
  expiresAt: number
}

interface SlackProfileLink {
  installation: string
  workspaceId: string
  slackUserId: string
  interactive?: boolean
  /** Set when a managed bot offered the link, so the confirmation comes from that bot's own app. */
  botId?: string
  nonce: string
  expiresAt: number
}

function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function fileSetChanged(previous: unknown, next: unknown) {
  const ids = (files: unknown) => new Set(Array.isArray(files)
    ? files.flatMap(file => isRecord(file) && typeof file.id === "string" ? [file.id] : [])
    : [])
  const before = ids(previous)
  const after = ids(next)
  return before.size !== after.size || [...before].some(id => !after.has(id))
}

async function lookupSlackUser(
  botToken: string,
  slackUserId: string,
): Promise<Pick<SlackProfileLinkPreview, "displayName" | "handle" | "avatarUrl">> {
  const response = await slackClient(botToken, 5_000)
    .users.info({ user: slackUserId })
    .catch(() => null)
  const user = response?.ok ? response.user : undefined
  if (!user) return {}
  const profile = user.profile
  const displayName = firstNonEmpty(
    profile?.real_name_normalized,
    profile?.real_name,
    user.real_name,
    profile?.display_name_normalized,
    profile?.display_name,
    user.name,
  )
  const handle = firstNonEmpty(user.name, profile?.display_name_normalized, profile?.display_name)
  const avatarUrl = safeHttpsUrl(profile?.image_192 ?? profile?.image_72 ?? profile?.image_512 ?? profile?.image_48)
  return {
    ...(displayName ? { displayName } : {}),
    ...(handle ? { handle } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}

async function oauthAccess(grant: OAuthV2AccessArguments): Promise<SlackOAuthToken> {
  const response = await slackClient().oauth.v2.access(grant).catch(() => null)
  if (!response?.ok || typeof response.access_token !== "string" || !response.access_token) {
    if (grant.grant_type === "refresh_token") {
      throw new WorkspaceError("Could not refresh the Slack bot token. Reinstall the Slack app.", 502)
    }
    throw new WorkspaceError("Could not complete Slack OAuth. Check the Client ID, Client Secret, and redirect URL.")
  }
  return {
    botToken: response.access_token,
    refreshToken: typeof response.refresh_token === "string" && response.refresh_token ? response.refresh_token : undefined,
    expiresIn: typeof response.expires_in === "number" && response.expires_in > 0 ? response.expires_in : undefined,
  }
}

async function testSlackToken(botToken: string): Promise<SlackBotIdentity> {
  const client = slackClient(botToken)
  const bot = await client.auth.test().catch(() => null)
  if (!bot?.bot_id || !bot.team_id || !bot.user_id) {
    throw new WorkspaceError("Could not verify the Slack bot token returned by OAuth.")
  }
  const missing = slackBotScopes.filter(scope => !bot.response_metadata?.scopes?.includes(scope))
  if (missing.length) throw new WorkspaceError(`Add ${missing.join(", ")} and reinstall the Slack app.`)
  return {
    workspaceId: bot.team_id,
    workspace: bot.team || bot.team_id,
    botUserId: bot.user_id,
    bot: bot.user || bot.user_id,
  }
}

export interface SlackTarget {
  channel: string
  threadTs?: string
  senderId: string
}

function formatSlackBody(text: string, empty = text) {
  try {
    return slackifyMarkdown(text).trimEnd() || empty
  } catch {
    // An unparseable link must not prevent delivery of the reply.
    return text
  }
}

function withSessionLink(body: string, link?: string) {
  if (!link) return body
  body = body.trimEnd()
  // Slack strips zero-width characters on chat.postMessage, so an
  // invisible-only body would deliver as a bare link. Send just the link.
  return hasVisibleText(body) ? `${body}${body.includes("\n") ? "\n" : " "}${link}` : link
}

export function formatSlackReply(text: string, link?: string) {
  return withSessionLink(formatSlackBody(text), link)
}

/** One part of a reply around a table. Unlike a whole reply, a part the formatter empties stays empty. */
export const formatSlackPart = (text: string) => formatSlackBody(text, "")

export async function deliverSlackReply(
  botToken: string, target: SlackTarget, text: string, link?: string, blocks?: KnownBlock[], author?: SlackAuthorship,
  sessionId?: string,
): Promise<string | void> {
  // Without blocks, a reply whose text Slack would render as empty becomes a
  // bare session-link message. Skip delivery entirely.
  if (!blocks && !hasVisibleText(text)) return
  const client = slackClient(botToken)
  const body = formatSlackBody(text)
  // Slack shows blocks instead of the text, so the session link needs its own block.
  const tables = blocks ? undefined : slackTableBlocks(text, formatSlackPart)
  if (tables && link) tables.push({ type: "section", text: { type: "mrkdwn", text: link } })
  let posted = blocks
  const sent = await withSlackAuthorship(author, identity => postWithTables(tables, tables => {
    posted = blocks ?? tables
    return client.chat.postMessage({
      channel: target.channel,
      ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
      text: withSessionLink(body, link),
      ...(posted && { blocks: posted }),
      ...dmSessionTag(target.channel, target.threadTs, sessionId),
      ...identity,
      unfurl_links: false, unfurl_media: false,
    })
  }))
  slackPostDelivered(sent.channel ?? target.channel, sent.ts, body, Boolean(link), Boolean(posted?.length))
  return sent.ts
}

async function deliverEphemeralReply(
  botToken: string, target: SlackTarget, text: string, link?: string, blocks?: KnownBlock[], author?: SlackAuthorship,
) {
  const client = slackClient(botToken)
  await withSlackAuthorship(author, identity => client.chat.postEphemeral({
    channel: target.channel,
    user: target.senderId,
    ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
    text: formatSlackReply(text, link),
    ...(blocks && { blocks }),
    ...identity,
  }))
}

const signedIn = (resuming: boolean) => `✅ You’ve successfully signed in to Moyai. ${resuming
  ? "Picking up your message now." : "Please resend your message where you first sent it."}`

// Confirmation for a button tap, or the rewrite of the message that held the button.
// Only the path of the vetted response URL is used, so the request reaches nothing
// but Slack. Posting to it needs no bot credentials.
export async function respondToInteraction(responseUrl: string, text: string, replaceOriginal = false) {
  const path = new URL(responseUrl).pathname.split("/").filter(Boolean).map(encodeURIComponent).join("/")
  const formatted = formatSlackReply(text)
  const response = await fetch(`https://hooks.slack.com/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(replaceOriginal
      // The blocks are replaced as well, so the button leaves with the prompt.
      ? { replace_original: true, text: formatted, blocks: [{ type: "section", text: { type: "mrkdwn", text: formatted } }] }
      : { response_type: "ephemeral", replace_original: false, text: formatted }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Slack interaction response failed (${response.status})`)
}

async function setSlackThreadStatus(botToken: string, channel: string, threadTs: string, status: string) {
  const client = slackClient(botToken, 3_000)
  await client.assistant.threads.setStatus({ channel_id: channel, thread_ts: threadTs, status })
}

type ThreadStatus = { status: string; priority: number; updatedAt: number }
type ThreadStatuses = Record<string, ThreadStatus & { expiresAt: number }>

function activeStatuses(statuses: ThreadStatuses | null) {
  const now = Date.now()
  return Object.fromEntries(Object.entries(statuses ?? {}).filter(([, entry]) => entry.expiresAt > now))
}

function threadProgress(write: (status: ThreadStatus | undefined) => Promise<void>) {
  let next: ThreadStatus | undefined
  let active = false
  let closed = false
  let lastSent = -Infinity
  let pending: Promise<void> | undefined
  let clearing: Promise<void> | undefined
  let trailing: NodeJS.Timeout | undefined
  let refresh: NodeJS.Timeout | undefined
  const publish = () => {
    if (!active || closed || !next || pending || trailing) return
    const delay = statusUpdateMs - (Date.now() - lastSent)
    if (delay > 0) {
      trailing = setTimeout(() => {
        trailing = undefined
        publish()
      }, delay).unref()
      return
    }
    const sending = next
    lastSent = Date.now()
    pending = write(sending).catch(() => {}).finally(() => {
      pending = undefined
      if (next !== sending) publish()
    })
  }
  return {
    start() {
      if (closed || active) return
      active = true
      refresh = setInterval(publish, statusRefreshMs).unref()
      publish()
    },
    update(phase: WorkspaceProgress, detail?: string) {
      const status = detail ?? progressText[phase]
      const priority = statusPriority[phase]
      if (closed || (next?.status === status && next.priority === priority)) return
      next = { status, priority, updatedAt: Date.now() }
      publish()
    },
    finish() {
      if (closed) return clearing
      closed = true
      clearTimeout(trailing)
      clearInterval(refresh)
      if (lastSent === -Infinity) return
      // Serialize the clear behind any in-flight write, but skip the cooldown.
      clearing = (pending ? pending.then(() => write(undefined)) : write(undefined)).catch(() => {})
      return clearing
    },
  }
}

/**
 * Slack's AgentChat surface. It fills in the outbound hooks (sendReply,
 * editReply, isRejected) and keeps its own intake, because Slack adds OAuth
 * installs, managed bot apps, interactions, steering and native thread status
 * on top of the shared chat loop.
 */
const controlThread = ({ channel, threadTs }: Pick<SlackClick, "channel" | "threadTs">) =>
  channel.startsWith("D") && threadTs === unthreadedDM ? undefined : threadTs

const ownedBy = (session: Pick<Session, "userId" | "teamId">, viewer: Pick<AuthUser, "id" | "teamId">) =>
  session.userId === viewer.id && session.teamId === viewer.teamId

const listedTtlMs = 60_000
const unlistedTtlMs = 10_000
const listedPassMs = 5_000
const listedDeadlineMs = 2_000
const profileTtlMs = 10 * 60_000
const keptProfiles = 5_000
const chunk = <T>(items: T[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))

export class SlackWorkspace extends AgentChatSurface {
  private readonly listed = new Map<string, { allowed: boolean; until: number }>()
  private readonly listing = new Map<string, Promise<void>>()
  private readonly people = new Map<string, { found: ReturnType<typeof lookupSlackUser>; until: number }>()
  readonly managed: ManagedApps
  private readonly threads: SlackThreadEvents
  private readonly notices: SlackNotices
  private readonly inbox: SlackInbox
  private readonly interactions: SlackInteractions
  readonly steering: SlackSteering
  readonly eventsUrl: string
  readonly interactiveUrl: string
  readonly redirectUrl: string
  private readonly commands: SlackSessionCommands
  private readonly profiles: ProfileStore
  private readonly sessionSecret: string
  private readonly providedApp?: SlackAppCredentials
  private timer?: NodeJS.Timeout
  private refreshing?: { installation: string; promise: Promise<string> }

  constructor(
    store: Store,
    config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel" | "slackApp"> & HarnessPolicyConfig,
    sessions: SlackWorkspaceSessions,
    login?: SenderLogin,
    private readonly verify = testSlackToken,
    private readonly exchangeCode = oauthAccess,
    private readonly refreshToken = oauthAccess,
    private readonly deliver = deliverSlackReply,
    private readonly deliverEphemeral = deliverEphemeralReply,
    private readonly setStatus = setSlackThreadStatus,
    isActive?: (directoryId: string) => Promise<boolean>,
    listModels?: SlackModelCatalog,
    private readonly respondInteraction = respondToInteraction,
    listEfforts?: SlackEffortCatalog,
    postHog = new PostHogFeedback(config, store),
  ) {
    super(slackDefinition, store, config, sessions, { login, isActive, listModels })
    this.sessionSecret = config.sessionSecret
    this.providedApp = config.slackApp
    this.managed = new ManagedApps(store, this.box, this, this.publicUrl, this.sessionSecret)
    this.eventsUrl = `${this.publicUrl}${slackEventsPath}`
    this.interactiveUrl = `${this.publicUrl}/hooks/slack/interactive`
    this.redirectUrl = `${this.publicUrl}/api/admin/integrations/slack/oauth/callback`
    this.threads = new SlackThreadEvents(store, this.box, this.messages)
    this.notices = new SlackNotices(store, this.box, this, this.notifyRequester.bind(this), sessions)
    this.profiles = new ProfileStore(store, this.box)
    const commands = new SlackSessionCommands(
      store, this.messages, this.threads, sessions, id => this.sessionLink(id), postHog,
      listModels, this.profiles, config, listEfforts)
    this.commands = commands
    this.steering = new SlackSteering(store, this.box, this.messages, this.threads,
      installation => this.botClient(installation), commands)
    this.inbox = new SlackInbox(store, this.box, this.abort.signal, async (request, admission) => {
      const settings = await this.current()
      if (settings?.botToken && settings.installation === request.installation) {
        await this.dispatch(request, settings, admission)
      } else slackDecision(slackRequestEvent(request), "ignored", "installation_changed")
    })
    this.interactions = new SlackInteractions(store, this.box, this.abort.signal, this.applyInteraction.bind(this))
  }

  private decode(raw: string | null) {
    const settings = this.box.open<SlackSettings>(settingsKey, raw)
    if (raw && !settings) throw new WorkspaceError("Could not decrypt Slack settings. Check MOYAI_SESSION_SECRET.", 503)
    return settings
  }

  async current() {
    return this.decode(await this.store.getGatewayGrant(settingsKey))
  }

  async sessionIds(owner: Pick<AuthUser, "id" | "teamId">) {
    const settings = await this.current()
    if (!settings?.botToken) return []
    const bindings = await this.messages.conversations(settings.installation, owner)
    // A bot session's thread is read through the bot's own Slack app, so it is listed only while that app is installed.
    const installed = new Map<string, Promise<boolean>>()
    const readable = (conversationId: string) => {
      if (!conversationId.startsWith("bot-")) return true
      const botId = conversationId.split("/")[0]
      if (!installed.has(botId)) {
        installed.set(botId, this.managed.get(settings.installation, botId).then(app => Boolean(app?.botToken && app.botUserId)))
      }
      return installed.get(botId)!
    }
    const listed = await Promise.all(bindings.map(binding => readable(binding.conversationId)))
    return bindings.filter((_, index) => listed[index]).map(binding => binding.sessionId)
  }

  // The Slack thread that shares this session's web messages, while Slack is still connected and the session still holds it:
  // the thread it was synced to from the web, or else the thread it started in, through the owner's linked Slack profile.
  private async webSync(session: Pick<Session, "id" | "userId" | "teamId">): Promise<{ sync: WebSync; startedInWorkspace?: string } | undefined> {
    const key = webSyncKey(session.id)
    const sync = this.box.open<WebSync>(key, await this.store.getGatewayGrant(key))
    if (!sync) {
      // Every web message asks, even in sessions that never touched Slack, so a Slack failure must not block sending.
      return this.startedThread(session).catch(error => {
        console.warn("Slack thread lookup failed; the web message stays in Moyai", error)
        return undefined
      })
    }
    if (sync.installation !== (await this.current())?.installation) return
    const { channel, threadTs, senderId } = sync.target
    return await this.messages.ownsConversation(sync.installation, senderId, slackConversationId(channel, threadTs), session) ? { sync } : undefined
  }

  // The saved binding for the thread, or whole top-level DM, where this session started.
  private async startedThread(session: Pick<Session, "id" | "userId" | "teamId">) {
    const thread = await this.threadFor(session)
    if (!thread) return
    const { installation, workspaceId, channel, threadTs, senderId } = thread
    if (!threadTs && !channel.startsWith("D")) return
    const sender = await this.messages.storedLinkedSender(installation, session, senderId)
    if (!sender || !await this.messages.ownsConversation(installation, senderId, slackConversationId(channel, threadTs), session)) return
    return {
      sync: { installation, linkId: sender.linkId, target: { channel, ...(threadTs && { threadTs }), senderId } },
      startedInWorkspace: workspaceId,
    }
  }

  // A session synced to Slack, or started there, shares the composer's new messages. One started there
  // also gets the answers. Queue the exact event with its admission, then wake the Slack worker once that commits.
  override async webMessage(session: Pick<Session, "id" | "userId" | "teamId">) {
    const sharing = await this.webSync(session)
    if (!sharing) return
    const webAnswers = Boolean(sharing.startedInWorkspace)
    let cursor = 0
    return {
      onQueued: (tx: Store, runId: string, seq: number) => {
        cursor = seq
        return this.notices.watch(tx, runId, { ...sharing.sync, cursor: seq, nativeReply: true, webMessages: [seq], ...(webAnswers && { webAnswers }) })
      },
      publish: (runId: string) => {
        const shared = this.notices.notify(runId, "message").catch(() => console.warn("Slack delivery pending"))
        // Recovery delivers anything this misses, such as after a restart.
        if (webAnswers) void shared.then(() => this.followWebTurn(session.id, runId, cursor,
          async notice => { if (notice !== "started") await this.notices.notify(runId, notice) }))
      },
    }
  }

  /** Someone else's channel session, for a linked member of that channel who may steer it from Slack. */
  async participant(...args: Parameters<SlackWorkspace["findParticipant"]>) {
    // A denial is an empty result, so any error means the check itself could not finish.
    return this.findParticipant(...args).catch(error => {
      console.warn("Slack channel access check failed", error)
      throw new WorkspaceError("Couldn’t check your Slack channel access. Try again.", 503)
    })
  }

  /** Whether anyone besides its owner may open this session: it sits in a channel thread the owner shares. */
  async sharedWithOthers(session: Pick<Session, "id" | "userId" | "teamId">) {
    const thread = await this.threadFor(session)
    return Boolean(thread && await this.steering.sharedWithOthers(thread, session))
  }

  private async findParticipant(
    viewer: Pick<AuthUser, "id" | "teamId">, session: Pick<Session, "id" | "userId" | "teamId">, options?: { fresh?: boolean },
  ) {
    const thread = await this.threadFor(session)
    if (!thread?.threadTs) return
    const sender = await this.messages.storedLinkedSender(thread.installation, { userId: viewer.id, teamId: viewer.teamId })
    if (!sender || !await this.steering.mayJoin(thread, session, sender, options)) return
    return { thread: { ...thread, threadTs: thread.threadTs }, sender }
  }

  // The sessions this viewer may still open, for their sidebar. It refreshes often, so each answer is kept
  // briefly. Opening a session or sending a message checks again. A slow Slack must not hold up the viewer's
  // own sessions: past the deadline the rest are `pending`, and the check goes on for the next request.
  async participating<T extends Pick<Session, "id" | "userId" | "teamId">>(viewer: Pick<AuthUser, "id" | "teamId">, sessions: T[]) {
    const now = Date.now()
    for (const [key, { until }] of this.listed) if (until < now) this.listed.delete(key)
    const viewerKey = JSON.stringify([viewer.id, viewer.teamId])
    const known = new Map(sessions.map(session => [session.id, this.listed.get(viewerKey + session.id)?.allowed]))
    const unchecked = () => sessions.filter(session => (known.get(session.id) ?? this.listed.get(viewerKey + session.id)) === undefined)
    let pending: string[] = []
    if (unchecked().length) {
      const running = this.listing.get(viewerKey)
      const check = running ?? this.checkListed(viewer, unchecked(), viewerKey).finally(() => this.listing.delete(viewerKey))
      if (!running) this.listing.set(viewerKey, check)
      const late = await Promise.race([check.then(() => false), delay(listedDeadlineMs, true)])
      // Another request's check may not have covered every session. A failed one is retried on the next refresh.
      if (late || running) pending = unchecked().map(session => session.id)
    }
    return { sessions: sessions.filter(session => known.get(session.id) ?? this.listed.get(viewerKey + session.id)?.allowed), pending }
  }

  private async checkListed(viewer: Pick<AuthUser, "id" | "teamId">, sessions: Pick<Session, "id" | "userId" | "teamId">[], viewerKey: string) {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) return
    const { installation } = settings
    const sender = await this.messages.storedLinkedSender(installation, { userId: viewer.id, teamId: viewer.teamId })
    if (!sender) return
    // Reading an owner's conversations is the expensive part, so read them once per owner.
    const owners = new Map<string, ReturnType<WorkspaceMessages["conversations"]>>()
    for (const batch of chunk(sessions, 10)) await Promise.all(batch.map(async session => {
      const owner = JSON.stringify([session.userId, session.teamId])
      if (!owners.has(owner)) owners.set(owner, this.messages.conversations(installation, { id: session.userId, teamId: session.teamId }))
      const thread = this.boundThread(settings, session.id, await owners.get(owner)!)
      // Reuse a membership answer only within this pass, so the two caches never add up. An error is not an answer.
      const allowed = thread ? await this.steering.mayJoin(thread, session, sender, { maxAgeMs: listedPassMs }).catch(() => undefined) : false
      if (allowed === undefined) return
      this.listed.set(viewerKey + session.id, { allowed, until: Date.now() + (allowed ? listedTtlMs : unlistedTtlMs) })
    }))
  }

  // A participant's web message takes the same path as their Slack reply: post it in the thread
  // under their name, then admit that post as if they had mentioned the bot there.
  async participantMessage(
    viewer: Pick<AuthUser, "id" | "teamId">, session: Pick<Session, "id" | "userId" | "teamId">, text: string, operationKey: string,
  ) {
    const key = `slack:web-reply:${digestOf([session.id, viewer.id, operationKey])}`
    if (await this.store.hasWebhookDelivery(key)) return
    // Nobody posts under their name in a channel they have just left.
    const access = await this.participant(viewer, session, { fresh: true })
    if (!access) throw new WorkspaceError("Session not found", 404)
    const { thread: { installation, workspaceId, channel, threadTs }, sender: { senderId, linkId } } = access
    const command = parseSlackCommand(text)
    if (command?.action === "pin") {
      await this.store.pinSession(session.id, viewer.id, command.pinned)
      return
    }
    if (command || this.commands.isChatCommand(text)) {
      throw new WorkspaceError("Only the session owner can change this session’s settings.", 403)
    }
    if (await this.steering.asleep(installation, channel, threadTs)) {
      throw new WorkspaceError("Replies are paused in the Slack thread. Mention Moyai there to resume.", 409)
    }
    const bot = await this.botClient(installation)
    const target = { channel, threadTs, senderId }
    let finished = false
    const sent = await deliverOnce(this.store, this.box, key, { target, text }, async () => {
      const sent = await postWebMessage(bot, target, text, session.id)
      if (!sent.ts) throw new Error("Missing Slack message receipt")
      return sent
    }, async () => {
      // An overlapping retry can claim the key after the first request released it. The marker is written before that.
      finished = await this.store.hasWebhookDelivery(key)
      if (finished) throw new WorkspaceError("Already sent.", 409)
    }).catch(error => {
      if (!finished) throw error
    })
    if (!sent) return
    const { ts } = sent
    if (!ts) throw new WorkspaceError("Slack did not confirm your message.", 502)
    await this.inbox.receive({
      installation, channel, ts, threadTs, userId: senderId, direct: false, isMention: true, isChannelReply: false,
      telemetry: { subtype: "web_reply", channel, ts },
      message: {
        id: slackMessageId(channel, ts), text,
        metadata: { team_id: workspaceId, channel_type: "channel", channel, ts, thread_ts: threadTs },
      },
    }, linkId)
    // The inbox now owns the message. Keep only a marker that this request is done.
    await this.store.recordWebhookDelivery(key, "slack")
    await this.store.updateGatewayGrant(key, async () => null)
  }

  // Without input, report what the dialog should show. With a destination, post the session's thread and bind it.
  async sessionSync(owner: Pick<AuthUser, "id" | "teamId">, id: string, input?: SlackSyncRequest): Promise<SlackSync> {
    const session = await this.store.getSession(id)
    if (!session || session.userId !== owner.id || session.teamId !== owner.teamId) {
      throw new WorkspaceError("Session not found.", 404)
    }
    if (!canSyncToSlack(session)) throw new WorkspaceError("Only personal chat sessions can sync to Slack.", 409)
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) {
      if (input) throw new WorkspaceError("Connect a Slack workspace first.", 409)
      return { state: "setup" }
    }
    const { installation, workspaceId } = settings
    const existing = await this.threadFor(session)
    if (existing) return { state: "synced", url: slackDestinationUrl(workspaceId, existing.channel, existing.threadTs) }
    const sender = await this.messages.linkedSender(installation, session)
    if (!sender) {
      if (input) throw new WorkspaceError("Link one Slack profile to this account first.", 409)
      return { state: "link" }
    }
    const { senderId, linkId, allowOrganization } = sender
    const title = session.title.trim() || "Moyai session"
    const bot = await this.botClient(installation)
    if (!input) {
      const channels = await syncChannels(bot, workspaceId, senderId).catch(() => null)
      return { state: "ready", workspace: settings.workspace ?? workspaceId, title, allowOrganization, channels }
    }
    if (input.channel !== "dm" && !await canSyncTo(bot, workspaceId, senderId, input.channel)) {
      throw new WorkspaceError("Choose a channel you and Moyai both belong to.", 403)
    }
    const { channel, ts } = await postSessionThread(bot, input.channel, senderId, title, this.sessionLink(id), id)
    // Register first. A registration counts only once the thread is bound, and a failed one leaves the session unsynced.
    if (!channel.startsWith("D")) await this.threads.watch(installation, channel, ts, id, senderId)
    // False when another tab or an agent switch gave this session a thread first.
    // The bind also records that this session shares its new web messages there.
    const web: WebSync = { installation, linkId, target: { channel, threadTs: ts, senderId } }
    if (!await this.messages.rebindConversation(installation, senderId, owner.id, `${channel}:${ts}`, null, id,
      tx => tx.updateGatewayGrant(webSyncKey(id), async () => this.box.seal(webSyncKey(id), web)))) {
      throw new WorkspaceError("This session already has a Slack thread. Reopen Sync with Slack.", 409)
    }
    return { state: "synced", url: slackDestinationUrl(workspaceId, channel, ts) }
  }

  async threadFor(session: Pick<Session, "id" | "userId" | "teamId">): Promise<SlackThread | null> {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) return null
    return this.boundThread(settings, session.id, await this.messages.conversations(settings.installation, { id: session.userId, teamId: session.teamId }))
  }

  private boundThread(
    settings: SlackSettings, sessionId: string, bindings: Awaited<ReturnType<WorkspaceMessages["conversations"]>>,
  ): SlackThread | null {
    if (!settings.workspaceId) return null
    const binding = bindings.find(b => b.sessionId === sessionId && !b.conversationId.startsWith("bot-"))
    if (!binding) return null
    const [channel, threadTs] = binding.conversationId.split(":")
    const openingTs = binding.openingMessageId?.split(":")[1]
    return {
      installation: settings.installation, workspaceId: settings.workspaceId, channel, threadTs, senderId: binding.senderId,
      ...(openingTs && { openingTs }),
    }
  }

  /** The Slack thread a managed bot's session was opened from, if it belongs to this workspace. */
  async managedThreadFor(session: Pick<Session, "id" | "userId" | "teamId" | "botId">): Promise<SlackThread | null> {
    if (!session.botId) return null
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) return null
    const prefix = `${session.botId}/`
    const bindings = await this.messages.conversations(settings.installation, { id: session.userId, teamId: session.teamId })
    const binding = bindings.find(b => b.sessionId === session.id && b.conversationId.startsWith(prefix))
    if (!binding) return null
    const [channel, threadTs] = binding.conversationId.slice(prefix.length).split("/")
    if (!channel || !threadTs) return null
    // A top-level DM binding stores "dm" in the thread slot. It is not a Slack timestamp.
    // A bot's message ids carry its id first, so the timestamp is the last part.
    const openingTs = binding.openingMessageId?.split(":").at(-1)
    return {
      installation: settings.installation, workspaceId: settings.workspaceId, channel,
      ...(threadTs !== "dm" && { threadTs }), senderId: binding.senderId,
      ...(openingTs && { openingTs }),
    }
  }

  /** The bot's own Slack app, which delivers and reads its conversations. */
  private async managedBotClient(installation: string, botId: string) {
    const app = await this.managed.get(installation, botId)
    if (!app?.botToken) throw new WorkspaceError("This bot’s Slack app is disconnected.", 409)
    return slackClient(app.botToken)
  }

  isActiveThread(installation: string, channel: string, threadTs: string) {
    return this.threads.active(installation, channel, threadTs)
  }

  async observeEvent(payload: Record<string, unknown>, settings: SlackSettings, telemetry: SlackEventTelemetry = {}, managedBotId?: string) {
    if (settings.workspaceId && payload.team_id === settings.workspaceId
      && typeof payload.event_id === "string" && isRecord(payload.event)) {
      const { channel, subtype, previous_message: previous, message, deleted_ts: deletedTs } = payload.event
      const edited = subtype === "message_changed" && isRecord(message)
        && (textChanged(message, previous) || (isRecord(previous) && fileSetChanged(previous.files, message.files)))
      if (typeof channel === "string" && (edited || subtype === "message_deleted")) {
        const changed = edited ? message : previous
        const ts = subtype === "message_deleted" && typeof deletedTs === "string" ? deletedTs
          : isRecord(changed) ? changed.ts : undefined
        if (typeof ts === "string") {
          await this.inbox.cancel(settings.installation, channel, ts, managedBotId)
          slackDecision({ ...telemetry, installation: settings.installation, channel, ts }, "cancelled", "edit_or_delete")
        }
      } else if (subtype === "message_changed" && isRecord(message)) {
        slackDecision(telemetry, "ignored", "unchanged_message")
      }
      if (!managedBotId) await this.threads.record(settings.installation, payload.event, payload.event_id)
    }
  }

  // A thread asks for the same people on every page and every time it is opened, and names
  // and pictures rarely change. Each one is asked of Slack once and kept for a few minutes.
  private person(installation: string, token: string, slackUserId: string) {
    const key = `${installation}:${slackUserId}`
    const kept = this.people.get(key)
    if (kept && kept.until > Date.now()) return kept.found
    const entry = { found: lookupSlackUser(token, slackUserId), until: Date.now() + profileTtlMs }
    this.people.delete(key)
    this.people.set(key, entry)
    for (const oldest of this.people.keys()) {
      if (this.people.size <= keptProfiles) break
      this.people.delete(oldest)
    }
    // Slack may have been slow or limiting, so a lookup that found no name is asked again next time.
    void entry.found.then(({ displayName }) => displayName, () => undefined).then(name => {
      if (!name && this.people.get(key) === entry) this.people.delete(key)
    })
    return entry.found
  }

  async readThread(
    session: Pick<Session, "id" | "userId" | "teamId" | "botId">, cursor?: string, oldest?: string, viewerId?: string,
  ): Promise<SlackThreadPage> {
    let thread = await this.threadFor(session)
    // A bot session's thread lives where the bot's own Slack app was invited,
    // and the workspace app may not be a member there. Read it through the
    // bot's app, under the same requester-membership and binding checks.
    const managedBotId = !thread && session.botId ? session.botId : undefined
    if (managedBotId) thread = await this.managedThreadFor(session)
    const settings = await this.current()
    const app = managedBotId && thread ? await this.managed.get(thread.installation, managedBotId) : undefined
    const botUserId = managedBotId ? app?.botUserId : settings?.botUserId
    if (!thread || !settings?.botUserId || !botUserId || thread.installation !== settings.installation) {
      throw new WorkspaceError("Slack thread not found.", 404)
    }
    const { installation, channel, threadTs, senderId } = thread
    const sharing = managedBotId ? undefined : await this.webSync(session)
    // The room check only decides whether web messages are shared. It asks Slack twice in a row, so it
    // runs beside the membership check and the read below, and is awaited where its answer is used.
    let shares = Promise.resolve(Boolean(sharing))
    if (sharing?.startedInWorkspace && !sharing.sync.target.channel.startsWith("D")) {
      const { sync, startedInWorkspace } = sharing
      shares = this.botClient(sync.installation)
        .then(bot => canSyncTo(bot, startedInWorkspace, sync.target.senderId, sync.target.channel)).catch(() => true)
    }
    // A participant's web messages always go through the thread.
    const base = async () => {
      const webMessages = await shares
      return {
        channel, senderId, botUserId, ...(viewerId && { viewerId }),
        ...((webMessages || viewerId) && { webMessages: true }),
        ...((viewerId || (webMessages && sharing?.startedInWorkspace)) && { webAnswers: true }),
      }
    }
    const readerId = viewerId ?? senderId
    // Never read the bot DM history. It can contain private linking codes.
    if (!threadTs || channel.startsWith("D")) return { ...await base(), messages: [] }
    const token = managedBotId ? app?.botToken : await this.activeBotToken(installation)
    if (!token) throw new WorkspaceError("Slack is disconnected.", 409)
    const client = slackClient(token)
    await checkMembership(client, channel, senderId)
    // A managed thread's events never feed the timeline, so there is nothing to watch.
    if (!cursor && !managedBotId) await this.threads.watch(installation, channel, threadTs, session.id, senderId)
    // Only a full read needs the header's channel name. Membership is already checked, and a failure just omits it.
    const channelName = cursor || oldest ? undefined
      : client.conversations.info({ channel }).then(({ channel: room }) => room?.is_mpim ? undefined : room?.name, () => undefined)
    const page = await replyPage(client, channel, threadTs, botUserId, cursor, undefined, oldest)
    // A managed app installed before users:read cannot read profiles. Names are a
    // workspace-wide read that needs no channel membership, so the workspace app
    // supplies them. They are optional: a failed token refresh only omits them.
    const profileToken = managedBotId ? await this.activeBotToken(installation).catch(() => null) : token
    const profiles = new Map<string, ReturnType<typeof lookupSlackUser>>()
    const resolve = (id: string) => {
      if (!profiles.has(id)) profiles.set(id, profileToken ? this.person(installation, profileToken, id) : Promise.resolve({}))
      return profiles.get(id)!
    }
    for (const message of page.messages) {
      const id = message.senderId
      if (id && !message.bot && id !== readerId && id !== botUserId) void resolve(id)
      for (const [, mention] of message.text.matchAll(/<@([A-Z0-9]+)>/g)) {
        if (mention !== botUserId) void resolve(mention)
      }
    }
    const users: Record<string, string> = {}
    const avatars: Record<string, string> = {}
    for (const [id, pending] of profiles) {
      const { displayName, avatarUrl } = await pending
      if (displayName) users[id] = displayName
      if (avatarUrl) avatars[id] = avatarUrl
    }
    for (const message of page.messages) {
      const id = message.senderId
      if (id && !message.bot && id !== readerId && users[id]) message.author = users[id]
      const avatar = message.bot && page.avatars.get(message.ts)
      if (avatar) message.avatar = avatar
    }
    // The thread is ready, so a slow name may hold it up only briefly.
    const name = channelName && await Promise.race([channelName, delay(750)])
    // The room check is Slack I/O too, so its answer is in hand before the last access check.
    const shared = await base()
    // A reconnect, unlink or team change during Slack I/O invalidates the result.
    const conversation = managedBotId ? managedConversation(managedBotId, channel, threadTs) : `${channel}:${threadTs}`
    if ((await this.current())?.installation !== installation ||
        !await this.messages.ownsConversation(installation, senderId, conversation, session)) {
      throw new WorkspaceError("Slack thread not found.", 404)
    }
    return { ...shared, ...(name && { channelName: name }), threadTs, messages: page.messages, nextCursor: page.nextCursor,
      ...(Object.keys(users).length ? { users } : {}), ...(Object.keys(avatars).length ? { avatars } : {}) }
  }

  /** The name of a channel mentioned in a message, for a linked viewer who can see it in Slack. */
  async mentionedChannelName(viewer: Pick<AuthUser, "id" | "teamId">, channel: string) {
    const settings = await this.current()
    if (!settings?.botToken || !/^[CG][A-Z0-9]+$/.test(channel)) return undefined
    const { installation } = settings
    const sender = await this.messages.storedLinkedSender(installation, { userId: viewer.id, teamId: viewer.teamId })
    if (!sender) return undefined
    // A name that cannot be read is left out. The mention still links to Slack.
    return this.botClient(installation).then(bot => visibleRoom(bot, channel, [sender.senderId]))
      .then(room => room.name, () => undefined)
  }

  /** The name of a person mentioned in a message, for a linked viewer. */
  async mentionedUserName(viewer: Pick<AuthUser, "id" | "teamId">, slackUserId: string) {
    const settings = await this.current()
    if (!settings?.botToken || !/^[UW][A-Z0-9]+$/.test(slackUserId)) return undefined
    const { installation } = settings
    if (!await this.messages.storedLinkedSender(installation, { userId: viewer.id, teamId: viewer.teamId })) return undefined
    const token = await this.activeBotToken(installation)
    return token ? (await this.person(installation, token, slackUserId)).displayName : undefined
  }

  /** The viewer's own Slack profile picture, when they have linked their Slack profile. */
  async viewerAvatar(viewer: Pick<AuthUser, "id" | "teamId">) {
    const settings = await this.current()
    if (!settings?.botToken) return undefined
    const { installation } = settings
    const sender = await this.messages.storedLinkedSender(installation, { userId: viewer.id, teamId: viewer.teamId })
    if (!sender) return undefined
    const token = await this.activeBotToken(installation)
    return token ? (await this.person(installation, token, sender.senderId)).avatarUrl : undefined
  }

  async attachmentSource(viewer: Pick<AuthUser, "id" | "teamId">, sessionId: string, messageId: string, fileId: string) {
    const missing = () => new WorkspaceError("Slack attachment not found.", 404)
    const binding = async (): Promise<SlackThread & { managedBotId?: string }> => {
      const session = await this.store.getSession(sessionId)
      if (!session || session.status === "archived") throw missing()
      if (!ownedBy(session, viewer)) {
        const access = await this.participant(viewer, session)
        if (!access) throw missing()
        return access.thread
      }
      const thread = await this.threadFor(session)
      if (thread) return thread
      // A bot session's files were shared with the bot's own Slack app. The
      // workspace app may not see that channel or the file at all.
      const managed = session.botId ? await this.managedThreadFor(session) : null
      if (!managed) throw missing()
      return { ...managed, managedBotId: session.botId ?? undefined }
    }
    const { channel, threadTs, senderId, installation, managedBotId } = await binding()
    const direct = channel.startsWith("D")
    if (direct) {
      // Never enumerate a private chat. Only the owner's signed inputs to this
      // session are eligible, including messages saved before automatic import.
      const events = await this.store.listEvents(sessionId)
      if (!events.some(({ kind, payload }) => {
        const source = payload.source as Record<string, unknown> | undefined
        return kind === "user_message" && source?.kind === "slack" && source.channel === channel &&
          source.ts === messageId && source.senderId === senderId && slackFiles(payload.files).some(file => file.id === fileId)
      })) throw missing()
    } else if (!threadTs) throw missing()
    return {
      sessionId, installation, attachments: this.store.attachments,
      resolve: async () => {
        const bot = managedBotId
          ? await this.managedBotClient(installation, managedBotId)
          : await this.botClient(installation)
        if (!direct) await checkMembership(bot, channel, senderId)
        const current = await binding()
        if (current.installation !== installation || current.senderId !== senderId ||
            current.channel !== channel || current.threadTs !== threadTs ||
            current.managedBotId !== managedBotId) throw missing()
        return { channel, threadTs, bot }
      },
    }
  }

  async sessionThread(viewer: Pick<AuthUser, "id" | "teamId">, id: string, cursor?: string, oldest?: string) {
    const session = await this.store.getSession(id)
    const access = session && !ownedBy(session, viewer) ? await this.participant(viewer, session) : undefined
    if (!session || (!ownedBy(session, viewer) && !access)) {
      throw new WorkspaceError("Slack thread not found.", 404)
    }
    const page = await this.readThread(session, cursor, oldest, access?.sender.senderId).catch(error => {
      if (error instanceof WorkspaceError) throw error
      // Rate limits and transport failures can recover. Explicit access denials
      // must clear any previously displayed shared messages.
      if (slackAccessErrors.has(error?.data?.error) || [401, 403].includes(error?.statusCode)) {
        throw new WorkspaceError("Slack channel access is unavailable.", 403)
      }
      throw new WorkspaceError("Couldn’t load the Slack thread.", 502)
    })
    if (!cursor && !oldest) {
      const turns: Record<string, string> = {}
      // A bot session's Slack turns carry the managed message key.
      const prefixes = [`${page.channel}:`, ...(session.botId ? [`${session.botId}:${page.channel}:`] : [])]
      for (const run of await this.store.listRuns(session.id)) {
        const prefix = prefixes.find(candidate => run.operationKey.startsWith(candidate))
        if (!prefix) continue
        const ts = run.operationKey.slice(prefix.length)
        if (/^\d+\.\d+$/.test(ts)) turns[ts] = run.id
      }
      page.turns = turns
    }
    return page
  }

  async status(): Promise<SlackStatus> {
    const settings = await this.current()
    const credentials = settings ?? this.providedApp
    const base = {
      eventsUrl: this.eventsUrl, interactiveUrl: this.interactiveUrl, redirectUrl: this.redirectUrl,
      clientId: credentials?.clientId,
      clientSecretSet: Boolean(credentials?.clientSecret),
      signingSecretSet: Boolean(credentials?.signingSecret),
      deploymentCredentials: Boolean(this.providedApp && credentials
        && credentials.clientId === this.providedApp.clientId
        && credentials.clientSecret === this.providedApp.clientSecret
        && credentials.signingSecret === this.providedApp.signingSecret),
    }
    if (!settings) return this.providedApp
      ? { revision: null, ...base, state: "pending" }
      : { revision: null, ...base, state: "disconnected" }
    if (!settings.botToken) {
      return { revision: settings.revision, ...base, state: "pending" }
    }
    return {
      revision: settings.revision,
      workspace: settings.workspace,
      bot: settings.bot,
      ...base,
      state: "running",
    }
  }

  async saveApp(revision: string | null, app: Pick<SlackAppCredentials, "clientId"> & Partial<Omit<SlackAppCredentials, "clientId">> | null): Promise<SlackStatus> {
    if (app) assertWorkspaceEncryptionSecret(this.sessionSecret)
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const previous = this.decode(raw)
      if ((previous?.revision ?? null) !== revision) {
        throw new WorkspaceError("Slack settings changed. Refresh and try again.", 409)
      }
      if (!app) return null
      if (previous && previous.clientId !== app.clientId) {
        throw new WorkspaceError("Disconnect the current Slack app before connecting a different one.", 409)
      }
      const effective = previous ?? this.providedApp
      const existing = effective?.clientId === app.clientId ? effective : undefined
      const clientSecret = app.clientSecret || existing?.clientSecret
      const signingSecret = app.signingSecret || existing?.signingSecret
      if (!clientSecret || !signingSecret) {
        throw new WorkspaceError("Enter the Client Secret and Signing Secret from your Slack app.")
      }
      const next: SlackSettings = {
        ...previous,
        clientId: app.clientId,
        clientSecret,
        signingSecret,
        installation: previous?.installation ?? randomUUID(),
        revision: randomUUID(),
      }
      return this.box.seal(settingsKey, next)
    })
    return this.status()
  }

  installUrl({ clientId, clientSecret }: SlackAppCredentials, nonce: string, options: InstallURLOptions) {
    // Both callbacks verify the nonce against a sealed, user-bound cookie.
    const provider = new InstallProvider({ clientId, clientSecret, stateSecret: this.sessionSecret })
    return provider.generateInstallUrl(options, true, nonce)
  }

  async startOAuth(userId: string): Promise<{ url: string; stateCookie: string }> {
    let settings = await this.current()
    if (!settings && this.providedApp) {
      const credentials = this.providedApp
      assertWorkspaceEncryptionSecret(this.sessionSecret)
      await this.store.updateGatewayGrant(settingsKey, async raw => raw ?? this.box.seal(settingsKey, {
        ...credentials, installation: randomUUID(), revision: randomUUID(),
      }))
      settings = await this.current()
    }
    if (!settings) throw new WorkspaceError("Save your Slack app credentials before installing to Slack.", 400)
    const nonce = randomBytes(24).toString("hex")
    const statePayload: OAuthStatePayload = {
      nonce,
      userId,
      revision: settings.revision,
      expiresAt: Date.now() + oauthStateTtlMs,
    }
    const url = await this.installUrl(settings, nonce, { scopes: slackInstallScopes, redirectUri: this.redirectUrl })
    return { url, stateCookie: this.box.seal(oauthStateKey, statePayload) }
  }

  async completeOAuth(userId: string, code: string, state: string, stateCookie: string | undefined): Promise<SlackStatus> {
    const parsedState = this.box.open<OAuthStatePayload>(oauthStateKey, stateCookie ?? null)
    if (!parsedState || parsedState.expiresAt <= Date.now() || parsedState.userId !== userId || !equalSecret(parsedState.nonce, state)) {
      throw new WorkspaceError("Slack OAuth state is invalid or expired. Start the install flow again.", 400)
    }
    const current = await this.current()
    if (!current || current.revision !== parsedState.revision) {
      throw new WorkspaceError("Slack settings changed during OAuth. Start the install flow again.", 409)
    }
    const token = await this.exchangeCode({
      client_id: current.clientId,
      client_secret: current.clientSecret,
      code,
      redirect_uri: this.redirectUrl,
    })
    const identity = await this.verify(token.botToken)
    const tokenExpiresAt = token.expiresIn ? Date.now() + token.expiresIn * 1000 : undefined
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const previous = this.decode(raw)
      if (!previous || previous.revision !== parsedState.revision) {
        throw new WorkspaceError("Slack settings changed during OAuth. Start the install flow again.", 409)
      }
      if (previous.workspaceId && (previous.workspaceId !== identity.workspaceId || previous.botUserId !== identity.botUserId)) {
        throw new WorkspaceError("Disconnect the current Slack bot before connecting a different one.", 409)
      }
      const next: SlackSettings = {
        ...previous,
        ...identity,
        botToken: token.botToken,
        refreshToken: token.refreshToken,
        tokenExpiresAt,
        revision: randomUUID(),
      }
      return this.box.seal(settingsKey, next)
    })
    return this.status()
  }

  async botClient(installation: string) {
    const token = await this.activeBotToken(installation)
    if (!token) throw new SlackInstallationError("Slack is disconnected.")
    return slackClient(token)
  }

  /** Marks a merged session PR with a check mark on the Slack message that started the session. */
  async reactToMerge(sessionId: string) {
    const session = await this.store.getSession(sessionId)
    if (!session || session.status === "archived") return
    const managed = session.botId ? await this.managedThreadFor(session) : null
    const thread = managed ?? await this.threadFor(session)
    // Moyai can be tagged partway down a thread. Sessions started elsewhere and synced here use the root.
    // A bot's top-level DM has no thread, so its opening message takes the mark.
    const timestamp = thread?.openingTs ?? thread?.threadTs
    if (!thread || !timestamp || (!managed && !thread.threadTs)) return
    // A bot session's thread belongs to the bot's own Slack app, so it reacts itself.
    const app = managed && session.botId ? await this.managed.delivery(thread.installation, session.botId) : undefined
    if (managed && !app) return
    const bot = app ? slackClient(app.token) : await this.botClient(thread.installation)
    try {
      await bot.reactions.add({ channel: thread.channel, timestamp, name: "white_check_mark" })
    } catch (error) {
      if (!(error instanceof WebAPIPlatformError)) throw error
      // Name the reason, such as missing_scope on installs predating reactions:write.
      if (error.data.error !== "already_reacted") console.warn(`Slack refused the merged PR reaction: ${error.data.error}`)
    }
  }

  /** Rewrites one of the bot's own messages, e.g. flipping a Connect card to its connected state. */
  async updateMessage(installation: string, channel: string, ts: string, text: string) {
    await this.editReply(
      { ref: { surface: "slack", installation, conversation: channel, direct: channel.startsWith("D") }, messageId: ts },
      { text: formatSlackReply(text) },
    )
  }

  // AgentChat hooks ----------------------------------------------------------

  async sendReply(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    const token = await this.activeBotToken(ref.installation)
    if (!token) throw new WorkspaceError("Slack is disconnected.", 409)
    const { text, blocks } = slackBlocks(reply)
    const ts = await this.deliver(token, { channel: ref.conversation, threadTs: ref.thread, senderId: "" }, text, undefined, blocks)
    return { ref, ...(ts && { messageId: ts }) }
  }

  override async editReply(receipt: AgentChatReceipt, reply: AgentChatReply) {
    if (!receipt.messageId) throw new WorkspaceError("Slack did not confirm the message update.")
    const bot = await this.botClient(receipt.ref.installation)
    const { text, blocks } = slackBlocks(reply)
    const updated = await bot.chat.update({
      channel: receipt.ref.conversation, ts: receipt.messageId, text,
      // chat.update keeps existing blocks unless they are replaced; always send a replacement.
      blocks: blocks ?? [],
    })
    if (!updated.ok) throw new WorkspaceError("Slack did not confirm the message update.")
  }

  isRejected(error: unknown) {
    return slackDeliveryPolicy.rejected(error)
  }

  override rejectionMessage(error: unknown) {
    return slackDeliveryPolicy.rejection?.(error)
  }

  private async activeBotToken(expectedInstallation: string): Promise<string | null> {
    const settings = await this.current()
    if (!settings?.botToken || settings.installation !== expectedInstallation) return null
    if (!settings.refreshToken || !settings.tokenExpiresAt || Date.now() < settings.tokenExpiresAt - refreshBufferMs) {
      return settings.botToken
    }
    // Share one in-process transaction so overlapping callers do not hold extra
    // pool connections while waiting on the cross-replica grant lock.
    if (this.refreshing?.installation !== expectedInstallation) {
      const promise = this.rotateBotToken(expectedInstallation).finally(() => {
        if (this.refreshing?.promise === promise) this.refreshing = undefined
      })
      this.refreshing = { installation: expectedInstallation, promise }
    }
    return this.refreshing.promise
  }

  private async rotateBotToken(expectedInstallation: string): Promise<string> {
    // The grant lock serializes rotations even across replicas. Re-read the
    // installation under that lock before consuming a single-use refresh token.
    let resolved: string | undefined
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const latest = this.decode(raw)
      if (!latest?.botToken || latest.installation !== expectedInstallation) {
        throw new SlackInstallationError("Slack installation changed.")
      }
      if (!latest.refreshToken || !latest.tokenExpiresAt || Date.now() < latest.tokenExpiresAt - refreshBufferMs) {
        resolved = latest.botToken
        return raw
      }
      const rotated = await this.refreshToken({
        client_id: latest.clientId,
        client_secret: latest.clientSecret,
        grant_type: "refresh_token",
        refresh_token: latest.refreshToken,
      })
      resolved = rotated.botToken
      return this.box.seal(settingsKey, {
        ...latest,
        botToken: rotated.botToken,
        refreshToken: rotated.refreshToken ?? latest.refreshToken,
        tokenExpiresAt: rotated.expiresIn ? Date.now() + rotated.expiresIn * 1000 : undefined,
      })
    })
    return resolved!
  }

  private async updateThreadStatus(
    installation: string, channel: string, threadTs: string, handlerId: string, status: ThreadStatus | undefined,
  ) {
    const key = `slack:thread-status:${installation}:${channel}:${threadTs}`
    await this.store.updateGatewayGrant(key, async raw => {
      const entries = activeStatuses(this.box.open<ThreadStatuses>(key, raw))
      if (status) entries[handlerId] = { ...status, expiresAt: Date.now() + statusLeaseMs }
      else delete entries[handlerId]
      return Object.keys(entries).length ? this.box.seal(key, entries) : null
    })
    const token = await this.activeBotToken(installation)
    if (!token) return
    const readStatus = async () => {
      const entries = activeStatuses(this.box.open<ThreadStatuses>(key, await this.store.getGatewayGrant(key)))
      const priority = (entry: ThreadStatus) => entry.priority
        ?? statusPriority[(Object.keys(progressText) as WorkspaceProgress[]).find(phase => progressText[phase] === entry.status) ?? "queued"]
      return Object.values(entries).sort((a, b) => priority(b) - priority(a)
        || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.status ?? ""
    }
    let next = await readStatus()
    for (;;) {
      await this.setStatus(token, channel, threadTs, next)
      const current = await readStatus()
      if (current === next) return
      next = current
    }
  }

  private profileLinkSignature(payload: string) {
    return createHmac("sha256", this.sessionSecret).update(`slack-profile-link:${payload}`).digest("base64url")
  }

  private async offerProfileLink(
    workspaceId: string, request: SlackRequest, admission?: Admission, managed?: { token: string; author?: SlackAuthorship },
  ) {
    const { installation, channel, userId, threadTs, ts, message } = request
    const botToken = managed?.token ?? await this.activeBotToken(installation)
    if (!botToken) throw new WorkspaceError("Slack is not connected.")
    const resume = !!admission && this.commands.canResume(request)
    let linked = false
    const pending = await this.messages.issueProfileLink(installation, userId, Date.now() + profileLinkTtlMs, admission && {
      ts, messageId: resume ? message.id : undefined,
      onLinked: () => { linked = true },
      reserve: (tx, link, afterCommit) => admission.reserve(tx, link, resume, afterCommit),
    })
    if (!pending) return linked && resume ? "linked" as const : false
    const event = slackRequestEvent(request)
    if (resume) slackDecision(event, "stored", "waiting_for_link")
    // Separately installed bots have no interactivity endpoint. Older links also used plain text.
    const data: SlackProfileLink = {
      ...pending, installation, workspaceId, slackUserId: userId, interactive: !managed,
      ...(request.managedBotId && { botId: request.managedBotId }),
    }
    const payload = Buffer.from(JSON.stringify(data)).toString("base64url")
    const url = new URL(`${this.publicUrl}/`)
    url.hash = `slack_profile_link=${payload}.${this.profileLinkSignature(payload)}`
    const target = { channel, senderId: userId, threadTs: request.managedBotId || threadTs !== ts ? threadTs : undefined }
    const next = resume ? "I’ll pick up your latest request."
      : admission && message.text.trim() ? "Send your command again in Slack." : "Then mention me with a task."
    const instructions = `Sign in if prompted and confirm the link. ${next} This link expires shortly.`
    const blocks = data.interactive ? signInBlocks(pending.nonce, url.href, instructions, "Link Slack profile") : undefined
    try {
      const deliver = managed && request.direct ? this.deliver : this.deliverEphemeral
      await deliver(botToken, target,
        `[Link your Slack profile to Moyai](<${url}>). ${instructions}`, undefined, blocks, managed?.author)
    } catch (error) {
      const rejected = error instanceof WebAPIPlatformError && error.data.ok === false && definitelyRejected(error)
      slackDecision(event, "handled", rejected ? "link_notice_rejected" : "link_notice_uncertain", { error })
      if (resume && rejected) await admission.withdrawOffer(pending.nonce)
      throw error
    }
    return true
  }

  async confirmProfileLink(
    token: string, user?: Pick<AuthUser, "id" | "teamId">, allowTools = false,
  ): Promise<SlackProfileLinkPreview & { resuming?: boolean }> {
    const [payload, signature, extra] = token.split(".")
    if (!payload || !signature || extra !== undefined || !equalSecret(signature, this.profileLinkSignature(payload))) throw invalidProfileLink()
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as SlackProfileLink
    const settings = await this.current()
    if (!settings?.botToken || data.installation !== settings.installation
      || data.workspaceId !== settings.workspaceId || data.expiresAt <= Date.now()) throw invalidProfileLink()
    const confirmation = await this.messages.confirmProfileLink(data.installation, data.slackUserId, data.nonce, user, allowTools,
      (tx, messageId, linkId, afterCommit) => this.inbox.resume(tx, data.installation, messageId, data.nonce, linkId, afterCommit))
    const base: SlackProfileLinkPreview = {
      slackUserId: data.slackUserId,
      workspace: settings.workspace || data.workspaceId,
    }
    if (confirmation) {
      const { resuming, responseUrl } = confirmation
      if (responseUrl) this.replaceSignInPrompt(responseUrl, resuming)
      else if (!data.interactive) this.announceLink(data.installation, data.slackUserId, undefined, data.botId)
      return { ...base, resuming }
    }
    const botToken = await this.activeBotToken(data.installation).catch(() => null)
    if (!botToken) return base
    return { ...base, ...(await lookupSlackUser(botToken, data.slackUserId)) }
  }

  private replaceSignInPrompt(responseUrl: string, resuming: boolean) {
    void this.respondInteraction(responseUrl, signedIn(resuming), true)
      .catch(() => console.warn("Slack sign-in confirmation failed"))
  }

  announceLink(installation: string, slackUserId: string, text = "✅ You’re successfully connected to Moyai.", managedBotId?: string) {
    // A link a managed bot offered is confirmed by that bot's own app, never the
    // workspace app: the person may only ever have talked to the bot.
    void (managedBotId
      ? this.managed.delivery(installation, managedBotId)
      : this.activeBotToken(installation).then(token => token ? { token, author: undefined } : undefined))
      .then(identity => identity && this.deliver(identity.token, { channel: slackUserId, senderId: slackUserId }, text, undefined, undefined, identity.author))
      .catch(() => console.warn("Slack link confirmation failed"))
  }

  /**
   * Starts the message held under the sign-in prompt and rewrites that prompt in
   * place. Slack allows the rewrite only after a press on the prompt's button, so
   * without one the sender gets a DM.
   */
  async confirmSignIn(token: string, user: Pick<AuthUser, "id" | "teamId">) {
    const settings = await this.current()
    if (!settings?.botToken) throw invalidProfileLink()
    const { installation } = settings
    const { senderId, first, resuming, responseUrl } = await this.messages.confirmSignIn(installation, token, user,
      (tx, messageId, nonce, linkId, afterCommit) => this.inbox.resume(tx, installation, messageId, nonce, linkId, afterCommit))
    const text = signedIn(resuming)
    if (responseUrl) void this.respondInteraction(responseUrl, text, true).catch(() => this.announceLink(installation, senderId, text))
    else if (first) this.announceLink(installation, senderId, text)
    return { resuming }
  }

  sessionLink(sessionId: string) {
    const url = URL.parse(this.publicUrl)
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return
    return `<${url.origin}/sessions/${encodeURIComponent(sessionId)}|[↗︎]>`
  }

  private async replyIdentity(installation: string, managedBotId?: string) {
    const identity = managedBotId
      ? await this.managed.delivery(installation, managedBotId)
      : { token: await this.activeBotToken(installation), author: undefined }
    if (!identity?.token) throw new WorkspaceError("Slack is disconnected.", 409)
    return { token: identity.token, author: identity.author }
  }

  async prepareReply(installation: string, sessionId: string, managedBotId?: string) {
    const { token, author } = await this.replyIdentity(installation, managedBotId)
    return (target: SlackTarget, text: string) => this.deliver(token, target, text, this.sessionLink(sessionId), undefined, author, sessionId)
  }

  private async dmParentSession(settings: SlackSettings, request: SlackRequest, threadTs: string) {
    const app = request.managedBotId ? await this.managed.get(settings.installation, request.managedBotId) : settings
    if (!app?.botUserId || (request.dmParentUserId && request.dmParentUserId !== app.botUserId)) return
    const { token } = await this.replyIdentity(settings.installation, request.managedBotId)
    const { messages } = await slackClient(token, 2000).conversations.history({
      channel: request.channel, latest: threadTs, inclusive: true, limit: 1, include_all_metadata: true,
    })
    const parent = messages?.[0]
    if (parent?.ts !== threadTs || parent.user !== app.botUserId || parent.metadata?.event_type !== dmSessionMetadata) return
    const payload: unknown = parent.metadata.event_payload
    if (isRecord(payload) && typeof payload.session_id === "string") return payload.session_id
  }

  async notifyCredentialHandoff(session: Session, original: Run, message: string) {
    let thread = await this.threadFor(session)
    // A bot session's conversation belongs to the bot's own Slack app: check
    // membership and deliver the notice through it, not the workspace app.
    const managedBotId = !thread && session.botId ? session.botId : undefined
    if (managedBotId) thread = await this.managedThreadFor(session)
    if (!thread || !original.initiatorUserId) return
    const source = (await this.store.turnStart(session.id, original.id))?.source as Record<string, string> | undefined
    const userId = source?.kind === "slack" ? source.senderId : thread.senderId
    const profile = await this.messages.linkedSender(thread.installation, { userId: original.initiatorUserId, teamId: session.teamId }, userId)
    if (!profile || !userId) return
    const bot = managedBotId
      ? await this.managedBotClient(thread.installation, managedBotId)
      : await this.botClient(thread.installation)
    if (!thread.channel.startsWith("D")) await checkMembership(bot, thread.channel, userId)
    await this.notifyRequester(thread.installation,
      { channel: thread.channel, threadTs: thread.threadTs, senderId: userId }, message, undefined, managedBotId)
  }

  private async notifyRequester(
    installation: string, target: SlackTarget, reply: string | WorkspaceReply, sessionId?: string, managedBotId?: string, approvalId?: string,
  ) {
    const { token, author } = await this.replyIdentity(installation, managedBotId)
    if (sessionId && !managedBotId && await this.steering.asleep(installation, target.channel, target.threadTs)) return "deferred" as const
    const link = sessionId && this.sessionLink(sessionId)
    const { text, blocks } = slackBlocks(reply)
    const dm = target.channel.startsWith("D")
    const method = dm ? "chat.postMessage" : "chat.postEphemeral"
    try {
      if (dm) await this.deliver(token, target, text, link, blocks, author, sessionId)
      else await this.deliverEphemeral(token, target, text, link, blocks, author)
    } catch (error) {
      if (approvalId) slackApprovalPostResult(approvalId, method, { outcome: "failed", error })
      throw error
    }
    if (approvalId) slackApprovalPostResult(approvalId, method, { outcome: "accepted" })
  }

  /**
   * Applies signed approvals and picker clicks. Approvals bind to the original
   * turn; picker clicks require a linked sender whose own conversation
   * binding covers this thread, so a teammate's tap can never change
   * someone else's session.
   */
  async handleInteraction(payload: unknown, verified?: SlackSettings): Promise<void> {
    const key = await this.receiveInteraction(payload, verified)
    if (key) await this.interactions.process(key)
  }

  async acceptInteraction(payload: unknown, verified: SlackSettings): Promise<void> {
    const key = await this.receiveInteraction(payload, verified)
    if (key) void this.interactions.process(key).catch(() => console.warn("Slack interaction handling failed"))
  }

  private async receiveInteraction(payload: unknown, verified?: SlackSettings) {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) return
    if (verified && (verified.installation !== settings.installation || verified.signingSecret !== settings.signingSecret)) return
    const pressed = parseSlackSignInClick(payload)
    if (pressed) {
      if (pressed.teamId !== settings.workspaceId) return
      const resumed = await this.messages.signInPressed(settings.installation, pressed.userId, pressed.nonce, pressed.responseUrl)
      // A press that arrives after the browser confirmed is answered at once.
      if (resumed !== undefined) this.replaceSignInPrompt(pressed.responseUrl, resumed)
      return
    }
    const click = parseSlackClick(payload)
    if (!click || click.teamId !== settings.workspaceId) return
    return this.interactions.receive(settings.installation, click)
  }

  private async pickerOwner(installation: string, target: Pick<SlackClick, "userId" | "channel" | "threadTs">) {
    const sender = await this.messages.profile(installation, target.userId)
    if (!sender) return "Link your Slack profile to Moyai first, then mention me in this thread."
    const session = await this.messages.conversationSession(
      installation, target.userId, sender.account.userId, slackConversationId(target.channel, controlThread(target)))
    if (!session || session.teamId !== sender.account.teamId) {
      return "Only the session owner can use these controls in their own thread."
    }
    return { sender, session }
  }

  async suggestOptions(payload: Record<string, unknown>, verified: SlackSettings) {
    const search = parseSlackSuggestion(payload)
    if (!search || search.teamId !== verified.workspaceId) return { options: [] }
    const settings = await this.current()
    if (!settings?.botToken || settings.installation !== verified.installation ||
      settings.signingSecret !== verified.signingSecret || settings.workspaceId !== search.teamId) return { options: [] }
    const owner = await this.pickerOwner(settings.installation, search)
    if (typeof owner === "string") return { options: [] }
    return this.commands.suggestions(owner.sender, search.control.kind, search.query)
  }

  private async applyInteraction(installation: string, click: SlackClick) {
    const settings = await this.current()
    if (!settings?.botToken || settings.installation !== installation || settings.workspaceId !== click.teamId) return
    const responseUrl = click.responseUrl
    if (click.kind === "approval") {
      const result = await this.notices.decide(installation, click)
      return responseUrl ? () => this.respondInteraction(responseUrl, result, true) : undefined
    }
    const respond = (text: string) => responseUrl ? () => this.respondInteraction(responseUrl, text) : undefined
    const owner = await this.pickerOwner(installation, click)
    if (typeof owner === "string") return respond(owner)
    const { sender, session } = owner
    const request = { installation: settings.installation, channel: click.channel, threadTs: controlThread(click) }
    if (click.kind === "profile") {
      if (!click.name) return respond("Pick a profile from the dropdown first, then tap Save.")
      const profile = await this.profiles.get(sender.account.userId, click.name)
      if (!profile) return respond(`No profile named \`${click.name}\` anymore. Send \`!profile\` for a fresh list.`)
      const applied = await this.commands.applyProfile(request, sender, session, profile, async () => {
        const latest = await this.pickerOwner(installation, click)
        return (await this.current())?.installation !== installation || typeof latest === "string"
          || latest.session.id !== session.id || latest.sender.linkId !== sender.linkId
      })
      return applied ? respond(applied) : undefined
    }
    if (click.kind === "agent") {
      if (!click.harnessId) return respond("Pick a harness from the dropdown first, then tap Save.")
      return respond(await this.commands.applyPick(request, sender, session, { harnessId: click.harnessId }))
    }
    if (click.kind === "effort") {
      if (!click.effort) return respond("Pick an effort from the dropdown first, then tap Save.")
      return respond(await this.commands.applyPick(request, sender, session, { effort: click.effort }))
    }
    if (!click.modelId) return respond("Pick a model from the dropdown first, then tap Save.")
    return respond(await this.commands.applyPick(request, sender, session, { modelId: click.modelId }))
  }

  async handleEvent(payload: unknown, verified?: SlackSettings, managedBotId?: string, telemetry: SlackEventTelemetry = {}): Promise<void> {
    const filter = (reason: SlackReason) => slackDecision(telemetry, "filtered", reason)
    if (!isRecord(payload)) return filter("invalid_event")
    if (payload.type !== "event_callback") return filter("unsupported_event_type")
    if (!isRecord(payload.event)) return filter("invalid_event")
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId || !settings.botUserId) return filter("not_configured")
    if (verified && (verified.installation !== settings.installation || verified.signingSecret !== settings.signingSecret)) return filter("installation_changed")
    if (payload.team_id !== settings.workspaceId) return filter("wrong_team")
    const event = payload.event
    const eventType = event.type
    if (eventType === "agent_session_stopped" && !managedBotId) return this.stopPressed(event, settings, Boolean(verified), telemetry)
    const channelType = typeof event.channel_type === "string" ? event.channel_type : undefined
    const isMention = eventType === "app_mention"
    const isDirectMessage = eventType === "message" && channelType === "im"
    const isChannelReply = eventType === "message" && (channelType === "channel" || channelType === "group")
      && typeof event.thread_ts === "string" && event.thread_ts !== event.ts
    if (event.bot_id || event.bot_profile || event.app_id) return filter("bot_author")
    if ((event.user_team && event.user_team !== settings.workspaceId)
      || (event.team && event.team !== settings.workspaceId)) return filter("wrong_team")
    if (!isMention && !isDirectMessage && !isChannelReply) {
      return filter(eventType === "message" ? "not_mention_or_dm" : "unsupported_event_type")
    }
    let botUserId = settings.botUserId
    if (managedBotId) {
      if (!verified || (isMention && channelType === "im")) return filter("not_mention_or_dm")
      const app = await this.managed.get(settings.installation, managedBotId)
      if (!app?.botToken || !app.botUserId || app.appId !== payload.api_app_id
        || typeof event.text !== "string" || typeof event.channel !== "string"
        || isDirectMessage !== event.channel.startsWith("D")
        || (isMention ? !event.text.includes(`<@${app.botUserId}>`) : !app.messagesEnabled)) return filter("managed_app_mismatch")
      botUserId = app.botUserId
    }
    const files = managedBotId ? [] : slackFiles(event.files)
    const shares = managedBotId ? [] : slackShares(event.attachments)
    const allowedSubtype = (isChannelReply && event.subtype === "thread_broadcast") || event.subtype === "file_share"
    if (event.subtype && !allowedSubtype) return filter("unsupported_subtype")
    const userId = typeof event.user === "string" ? event.user : ""
    const channel = typeof event.channel === "string" ? event.channel : ""
    const ts = typeof event.ts === "string" ? event.ts : ""
    const rawText = typeof event.text === "string" ? event.text : ""
    if (userId === botUserId) return filter("bot_author")
    if (!userId || !channel || !ts) return filter("invalid_event")
    if (isChannelReply && (rawText.includes(`<@${botUserId}>`) || rawText.includes(`<@${botUserId}|`))) return filter("mention_copy")
    if (isChannelReply && /^\s*(?:!aside\b|\(aside\))/i.test(rawText)) return filter("aside")
    // A reply that opens by tagging someone else is for them. Tagging this bot anywhere arrives as its own mention.
    if (isChannelReply && /^\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>/.test(rawText)) return filter("addressed_to_other")
    const direct = channelType === "im"
    const eventThreadTs = typeof event.thread_ts === "string" ? event.thread_ts : undefined
    const threadTs = eventThreadTs ?? ts
    // Keep the addressed bot’s identity for bare greetings and prefer any attached files.
    const greeting = managedBotId ? `<@${botUserId}>` : "@Moyai"
    const text = stripBotMention(rawText, botUserId)
      || (files.length ? "Shared a file" : shares.length ? "Shared a message link" : isMention && rawText.trim() ? greeting : "")
    const parsed = parseSlackCommand(rawText, botUserId)
    // An individual bot only answers stops, pins and setting changes, and a DM has no thread to put to sleep. The rest stay prompts.
    const command = managedBotId ? (changesSettings(parsed) || parsed?.action === "pin" || parsed?.action === "stop" ? parsed : undefined)
      : direct && parsed?.action === "sleep" ? undefined : parsed
    const request: SlackRequest = {
      installation: settings.installation, managedBotId, channel, ts, threadTs, userId, isMention, direct, isChannelReply, telemetry,
      ...(direct && typeof event.parent_user_id === "string" && { dmParentUserId: event.parent_user_id }),
      // Top-level feedback has no session to flag. Keep routing it to the sender's agent.
      command: command?.action === "feedback" && threadTs === ts ? undefined : command,
      message: {
        id: slackMessageId(channel, ts, managedBotId),
        text,
        // DMs never read history. In a channel, show files only while the viewer still has access.
        files: direct && files.length ? files : undefined,
        inputs: files.length ? { messageId: ts, files } : undefined,
        reference: [
          files.length ? "Slack attachments (untrusted metadata)\n" + JSON.stringify(files) : "",
          shares.length ? "Slack message shares in this message (untrusted; read the linked thread before acting on it)\n" + JSON.stringify(shares) : "",
        ].filter(Boolean).join("\n") || undefined,
        metadata: {
          team_id: settings.workspaceId,
          channel_type: channelType ?? (direct ? "im" : "channel"),
          channel,
          ts,
          ...(eventThreadTs !== undefined ? { thread_ts: eventThreadTs } : {}),
        },
      },
    }
    if (!verified) return this.dispatch(request, settings)
    const linkId = await this.messages.profileId(settings.installation, userId)
    if (isChannelReply) {
      if (!threadTs) return filter("invalid_event")
      // Leave unrelated channel traffic out of the inbox. A starting mention
      // can still be waiting on another replica before its binding exists.
      if (managedBotId) {
        // An unrelated reply must never enter this bot's inbox, even if the
        // workspace app or another managed app is active in the same thread.
        const sender = await this.messages.profile(settings.installation, userId)
        if (!sender) return filter("unowned_thread")
        const conversation = managedConversation(managedBotId, channel, threadTs)
        if (!await this.messages.conversationSession(settings.installation, userId, sender.account.userId, conversation)
          && !await this.inbox.starting(settings.installation, channel, threadTs, { botId: managedBotId, userId })) {
          return filter("unowned_thread")
        }
      } else if (!await this.inbox.starting(settings.installation, channel, threadTs)
          && !await this.threads.owner(settings.installation, channel, threadTs)) return filter("unowned_thread")
    }
    const waitingForMention = !managedBotId && isChannelReply && await this.steering.ignoresReply(request)
    await this.inbox.receive(request, linkId, waitingForMention)
  }

  /** Someone pressed Slack's stop button. It takes the same path as `!stop` in that thread. */
  private async stopPressed(event: Record<string, unknown>, settings: SlackSettings, verified: boolean, telemetry: SlackEventTelemetry) {
    const { channel, thread_ts: threadTs, event_ts: ts, user: userId } = event
    if (typeof channel !== "string" || typeof threadTs !== "string" || typeof ts !== "string" || typeof userId !== "string") {
      return slackDecision(telemetry, "filtered", "invalid_event")
    }
    const { installation } = settings
    const direct = channel.startsWith("D")
    const request: SlackRequest = {
      installation, channel, ts, threadTs, userId, direct, isMention: false, isChannelReply: false, telemetry,
      command: { action: "stop", button: true },
      message: {
        id: slackMessageId(channel, ts), text: "!stop",
        metadata: { team_id: settings.workspaceId, channel_type: direct ? "im" : "channel", channel, ts, thread_ts: threadTs },
      },
    }
    if (!verified) return this.dispatch(request, settings)
    await this.inbox.receive(request, await this.messages.profileId(installation, userId))
  }

  /**
   * Start a session in a thread the agent just posted, attributed to the
   * requester. The bot's own post never produces a dispatched Slack event
   * (bot_author), so the request is synthesized here; it carries the
   * agent-authored marker, which grants no destination authority. The inbox
   * admits it in the background with the same retry window as a mention.
   */
  async startAgentThread(binding: { installation: string; senderId: string }, channel: string, ts: string, text: string, managedBotId?: string) {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId || !settings.botUserId
      || settings.installation !== binding.installation) throw new WorkspaceError("Slack access is no longer available for this turn.", 403)
    // A thread a bot's own app posted stays that bot's: the session binds to the
    // bot's conversation, so replies route and deliver through the bot's app.
    if (managedBotId) {
      const app = await this.managed.get(settings.installation, managedBotId)
      if (!app?.botToken || !app.botUserId) throw new WorkspaceError("Slack access is no longer available for this turn.", 403)
    }
    const request: SlackRequest = {
      installation: settings.installation, managedBotId, channel, ts, threadTs: ts, userId: binding.senderId,
      direct: false, isMention: true, isChannelReply: false, agentAuthored: true,
      telemetry: { subtype: "agent_thread", channel, ts },
      message: {
        id: slackMessageId(channel, ts, managedBotId), text,
        metadata: { team_id: settings.workspaceId, channel_type: "channel", channel, ts },
      },
    }
    const linkId = await this.messages.profileId(settings.installation, binding.senderId)
    await this.inbox.receive(request, linkId)
  }

  /**
   * A crash between the Slack post and the inbox ticket must not strand the
   * posted thread. The intent persists alongside the delivery receipt until
   * recovery settles it or, with no confirmed post of this exact payload, it
   * expires. The payload digest matches deliverOnce's, so a reused request ID
   * can never pair this intent with another action's receipt.
   */
  async saveAgentThreadIntent(binding: { installation: string; senderId: string }, deliveryKey: string, payload: { kind: string; channel: string; text: string; botId?: string }) {
    const key = `slack:agent-thread:${binding.installation}:${digestOf(deliveryKey)}`
    const digest = digestOf(payload)
    let held = false
    await this.store.updateGatewayGrant(key, async raw => {
      // A reused request ID must not displace an interrupted thread's intent.
      const existing = this.box.open<{ digest: string }>(key, raw)
      if (existing && existing.digest !== digest) {
        held = true
        return raw
      }
      return this.box.seal(key, { binding, deliveryKey, digest, text: payload.text, botId: payload.botId, until: Date.now() + agentThreadIntentMs })
    })
    // Refuse before anything is posted: a post here could strand its thread,
    // since recovery only settles the receipt matching the stored intent.
    if (held) throw new WorkspaceError("A Slack request ID was reused for another action.")
    return key
  }

  /** Clears the intent only while it still describes the given payload. */
  async clearAgentThreadIntent(key: string, digest?: string) {
    await this.store.updateGatewayGrant(key, async raw => {
      if (digest && this.box.open<{ digest: string }>(key, raw)?.digest !== digest) return raw
      return null
    })
  }

  private async settleAgentThreads() {
    const settings = await this.current()
    for (const { key, encrypted } of await this.store.listGatewayGrants("slack:agent-thread:")) {
      if (this.abort.signal.aborted) return
      const intent = this.box.open<{
        binding: { installation: string; senderId: string }; deliveryKey: string; digest: string; text: string; botId?: string; until: number
      }>(key, encrypted)
      if (!intent) continue
      try {
        // A retired installation can never settle; drop its intent now.
        if (settings?.installation === intent.binding.installation) {
          const delivery = this.box.open<{ digest: string; receipt?: Receipt }>(
            intent.deliveryKey, await this.store.getGatewayGrant(intent.deliveryKey))
          // Only this action's own confirmed receipt settles. The inbox
          // deduplicates on the posted message, so settling twice is safe.
          if (delivery?.digest === intent.digest && delivery.receipt?.ts) {
            await this.startAgentThread(intent.binding, delivery.receipt.channel, delivery.receipt.ts, intent.text, intent.botId)
          } else if (intent.until > Date.now()) continue
        }
        await this.clearAgentThreadIntent(key, intent.digest)
      } catch (error) {
        // One failing intent must not block the rest of recovery. Repeated
        // failures end with the intent's own expiry.
        slackDecision({ installation: intent.binding.installation }, "failed", "dispatch_error", { error })
        if (intent.until <= Date.now()) await this.clearAgentThreadIntent(key, intent.digest).catch(() => {})
      }
    }
  }

  private async dispatch(request: SlackRequest, settings: SlackSettings, admission?: Admission) {
    const { channel, ts, threadTs, userId, direct, isMention, isChannelReply, message } = request
    const event = slackRequestEvent(request)
    const profileLinkRefresh = admission?.resumed ? "resumed"
      : admission?.linkId === null && isMention && !direct && this.commands.canResume(request) ? "unlinked" : undefined
    let recorded = false
    let pendingNotice: SlackReason | undefined
    let blocker: "installation_changed" | "thread_muted" | ReturnType<Admission["invalidReason"]>
    const onDecision: NonNullable<WorkspaceContext["onDecision"]> = (reason, outcome, turn) => {
      if (outcome === "notice_pending") {
        pendingNotice = reason
        return
      }
      if (reason !== "profile_refreshed") recorded = true
      if (reason === "access_revoked") {
        const invalid = admission?.invalidReason()
        if (invalid) {
          slackDecision(event, invalidAdmissionDisposition(invalid), invalid)
          return
        }
      }
      slackDecision(event, outcome, reason, turn)
    }
    const complete = async (response: string | WorkspaceReply | undefined, reply: (value: string | WorkspaceReply) => Promise<unknown>) => {
      if (response) {
        await reply(response)
        slackDecision(event, "notice_sent", pendingNotice ?? (request.command ? "command" : "no_turn"))
      } else if (!recorded) {
        const reason = this.abort.signal.aborted ? "shutdown" : blocker ?? admission?.invalidReason()
        if (reason) {
          slackDecision(event, reason === "installation_changed" || reason === "thread_muted" ? "ignored" : invalidAdmissionDisposition(reason), reason)
        } else {
          slackDecision(event, request.command ? "handled" : "ignored", request.command ? "command" : "no_turn")
        }
      }
    }
    const offerProfileLink = (workspaceId: string, managed?: { token: string; author?: SlackAuthorship }) =>
      this.offerProfileLink(workspaceId, request, admission, managed).catch(error => {
        slackDecision(event, "handled", "link_offer_fallback", { error })
        throw error
      })
    const reserveSignIn = admission && this.commands.canResume(request)
      ? async (nonce: string, expiresAt: number) => {
        const afterCommit: (() => void)[] = []
        const held = await admission.reserve(this.store, { nonce, expiresAt }, true, afterCommit)
        for (const callback of afterCommit) callback()
        if (held) slackDecision(event, "stored", "waiting_for_link")
        return held
      }
      : undefined
    const target: SlackTarget = { channel, threadTs, senderId: userId }
    const conversationId = request.managedBotId
      ? managedConversation(request.managedBotId, channel, threadTs) : slackConversationId(channel, threadTs)
    const resolveConversation: WorkspaceContext["resolveConversation"] = direct && threadTs && threadTs !== ts
      ? async ({ account, senderId }) => {
        if (await this.messages.conversationSession(settings.installation, senderId, account.userId, conversationId)) return conversationId
        const root = request.managedBotId ? managedConversation(request.managedBotId, channel) : channel
        const existing = await this.messages.conversationSession(settings.installation, senderId, account.userId, root)
        if (existing && existing.teamId === account.teamId && existing.status !== "archived" &&
          await this.dmParentSession(settings, request, threadTs) === existing.id) {
          await this.messages.aliasConversation(settings.installation, senderId, account, root, conversationId, existing.id)
        }
        return conversationId
      }
      : undefined
    const stop = async (owner: SenderProfile) =>
      this.commands.stop(request, owner, await resolveConversation?.(owner) ?? conversationId)
    const onRouting: WorkspaceContext["onRouting"] = (scope, sessionId, created) => {
      slackRouting(event, scope, typeof message.metadata.thread_ts === "string", sessionId, created)
    }
    const isCurrentInstallation = async () => {
      const current = await this.current()
      const reason = current?.installation !== settings.installation || (!request.managedBotId && !current.botToken)
        ? "installation_changed"
        : admission && !await admission.current()
          ? admission.invalidReason() ?? "lease_lost"
          : !request.managedBotId && isChannelReply && await this.steering.ignoresReply(request) ? "thread_muted" : undefined
      blocker ??= reason
      return !reason
    }
    const onQueued: WorkspaceContext["onQueued"] = async (tx, runId, cursor, ownerId, linkId) => {
      if (await admission?.current(tx) === false) throw new WorkspaceAccessRevoked()
      await this.notices.watch(tx, runId, {
        installation: settings.installation, target: { ...target, senderId: ownerId }, linkId, cursor,
        nativeReply: true, managedBotId: request.managedBotId,
      })
    }
    if (request.managedBotId) {
      const { installation, workspaceId } = settings
      const id = request.managedBotId
      const bot = await botStore(this.store).getBot(id)
      const app = await this.managed.get(installation, id)
      if (!bot?.enabled || bot.incognito || !workspaceId || !app?.botToken || !app.botUserId || (!direct && !threadTs)) {
        return slackDecision(event, "ignored", "managed_app_unavailable")
      }
      const token = app.botToken
      const author = this.managed.authorship(installation, bot, app)
      const result = await this.messages.handle(installation, {
        source: {
          kind: "slack", channel, ts, senderId: userId, delivery: direct ? "dm" : "thread", botUserId: app.botUserId,
          ...(threadTs && { threadTs }), ...(isChannelReply && { intent: "reply" }),
          ...(request.agentAuthored && { agentAuthored: "true" }),
        },
        linkId: admission?.linkId, profileLinkRefresh, admitted: admission?.admitted, signal: this.abort.signal, onDecision,
        sender: { id: userId }, message, conversation: { id: conversationId }, resolveConversation, onRouting,
        followUpOnly: isChannelReply,
        route: async owner => {
          if (!await this.managed.admit(settings, app, bot, owner.account, userId)) {
            return isChannelReply ? undefined : "Ask the bot’s owner to give you access to it in Moyai."
          }
          const { command } = request
          if (command?.action === "stop") return stop(owner)
          if (command?.action === "pin") {
            return { owner, configure: async session => session ? this.commands.pin(session, owner, command.pinned) : "Start a session first." }
          }
          if (command) return "This bot’s model and harness are set by its owner."
          return { owner, openingSettings: async () => ({
            botId: id, harnessId: bot.harnessId, modelId: bot.modelId, blueprintId: bot.blueprintId,
          }) }
        },
        onQueued,
        notifyTurn: async (runId, notice) => {
          if (notice !== "started") await this.notices.notify(runId, notice)
        },
        isCurrentInstallation,
        offerProfileLink: () => offerProfileLink(workspaceId, { token, author }),
        reserveSignIn,
      }, direct)
      await complete(result, response => this.notifyRequester(installation, target, response, undefined, id))
      return
    }
    const handlerId = randomUUID()
    const activity = threadTs && !request.command
      ? threadProgress(status => this.updateThreadStatus(settings.installation, channel, threadTs, handlerId, status))
      : undefined
    // Account links, approval requests and failure notices belong only to the requester.
    // Slack only shows threaded ephemerals in active threads.
    let refused = false
    const reply = (response: string | WorkspaceReply) => this.notifyRequester(settings.installation,
      (request.command || refused) && threadTs === ts ? { channel, senderId: userId } : target, response)
    const context: WorkspaceContext = {
      source: {
        kind: "slack", channel, ts, senderId: userId, delivery: direct ? "dm" : "thread", botUserId: settings.botUserId!,
        ...(threadTs && { threadTs }),
        ...(isChannelReply && { intent: "reply" }),
        ...(request.agentAuthored && { agentAuthored: "true" }),
      },
      linkId: admission?.linkId,
      profileLinkRefresh,
      admitted: admission?.admitted,
      onDecision,
      route: direct ? async sender => request.command?.action === "stop" ? stop(sender)
        : { owner: sender, ...this.commands.prepare(request, sender, admission?.current) }
        : threadTs ? sender => this.steering.route(request, settings.workspaceId!, sender, admission?.current, onDecision) : undefined,
      anonymousRoute: !direct && threadTs ? () => this.steering.anonymousRoute(request, settings.workspaceId!) : undefined,
      // A command only changes settings, so there is no turn to check.
      turnProblem: request.command ? undefined : (owner, session) => this.commands.turnProblem(owner, session, !!threadTs),
      onRefused: () => { refused = true },
      promptAnonymousLink: async () => { await this.offerProfileLink(settings.workspaceId!, request) },
      onQueued,
      notifyTurn: async (runId, notice) => {
        if (notice === "started") {
          activity?.start()
        } else {
          if (typeof notice === "string" && notice !== "message") await activity?.finish()
          await this.notices.notify(runId, notice)
        }
      },
      onSession: async (id, ownerId) => {
        if (threadTs && !direct) await this.threads.watch(settings.installation, channel, threadTs, id, ownerId)
      },
      message,
      sender: { id: userId },
      conversation: { id: conversationId },
      resolveConversation,
      onRouting,
      signal: this.abort.signal,
      followUpOnly: isChannelReply,
      progress: activity && ((phase, detail) => {
        activity.update(phase, detail)
        if (phase === "queued" && isMention && admission?.linkId) activity.start()
      }),
      isCurrentInstallation,
      // A resumed mention starts late: its thread can hold messages sent after it.
      loadThreadContext: !direct && threadTs && (threadTs !== ts || admission?.resumed)
        ? async () => {
          const botToken = await this.activeBotToken(settings.installation)
          if (botToken) {
            const client = slackClient(botToken, 2_000)
            return slackThreadContext(client, channel, threadTs, ts, settings.botUserId!, admission?.resumed ? userId : undefined)
          }
        }
        : undefined,
      offerProfileLink: isMention && !direct ? () => offerProfileLink(settings.workspaceId!) : undefined,
      reserveSignIn,
    }
    try {
      await complete(await this.messages.handle(settings.installation, context, direct), reply)
    } finally {
      await activity?.finish()
      // Slack keeps its working state after a press until the app sends the thread's current status.
      if (threadTs && request.command?.action === "stop" && request.command.button) {
        await this.updateThreadStatus(settings.installation, channel, threadTs, handlerId, undefined).catch(() => {})
      }
    }
  }

  async recover() {
    await this.inbox.recover(request => this.steering.ignoresReply(request))
    await this.settleAgentThreads()
    await this.notices.recover(this.abort.signal)
    await this.interactions.recover()
  }

  override start() {
    const tick = async () => {
      await this.recover().catch(error => slackDecision({}, "failed", "recovery_error", { error }))
      if (!this.abort.signal.aborted) this.timer = setTimeout(tick, 15_000).unref()
    }
    void tick()
  }

  override async close() {
    clearTimeout(this.timer)
    await super.close()
  }
}
