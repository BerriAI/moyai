import { randomUUID } from "node:crypto"
import type { TeamsStatus } from "@moyai/shared"
import { AgentChatSurface, type AgentChatConfig, type AgentChatDeps } from "../agentchat/surface.js"
import { UnpublishedDeliveryError } from "../agentchat/delivery.js"
import type { AgentChatReceipt, AgentChatReply, ConversationRef, InboundEvent, RawRequest } from "../agentchat/types.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, WorkspaceError, type WorkspaceSessions } from "../workspace/messages.js"
import {
  activityTenant, connectorConversation, parseActivity, readActivity, teamsActivity, trustedServiceUrl,
} from "./activity.js"
import { TeamsTokenClient, TeamsTokenVerifier } from "./auth.js"
import { teamsDefinition } from "./definition.js"
import type { SetupRuns, SharedRun } from "./setup.js"

/** A Bot Connector response. `status` decides whether a failed send is safe to retry. */
export class TeamsApiError extends Error {
  constructor(readonly status: number, action: string, readonly retryAfterMs?: number) {
    super(`Microsoft Teams returned ${status} while trying to ${action}.`)
  }
}

/** Retry-After is either seconds or an HTTP date. */
function retryAfter(header: string | null, now = Date.now()) {
  if (!header) return undefined
  const seconds = Number(header)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

/** Per conversation: the regional connector URL that delivered its last activity. */
type TeamsConversation = { serviceUrl: string }

const settingsKey = "teams:workspace"
const setupPrefix = "teams:setup:"

/** The single-tenant Azure Bot an admin connected in Settings, stored encrypted. */
export interface TeamsSettings {
  clientId: string
  clientSecret: string
  tenantId: string
  /** Account links are keyed by this. It changes with the app or tenant ID, so a different bot starts with fresh links. */
  installation: string
  revision: string
}

export type TeamsAppInput = Pick<TeamsSettings, "clientId" | "clientSecret" | "tenantId">

/**
 * Microsoft Teams on AgentChat, through the Bot Framework connector.
 *
 * Inbound: Bot Framework activities, authenticated by their JWT (auth.ts) and
 * parsed into neutral messages (activity.ts). Outbound: Connector REST calls.
 * Everything else (linking, sessions, typing, replies, approvals) is the
 * shared AgentChat loop.
 *
 * The bot comes from Settings (saved encrypted, like the Slack app), else from the
 * deployment's TEAMS_* values. It is read per request, so connecting, rotating the
 * secret or disconnecting takes effect without a restart.
 */
export class TeamsChat extends AgentChatSurface {
  readonly messagingEndpoint: string
  private readonly provided?: NonNullable<AppConfig["teams"]>
  private readonly sessionSecret: string
  /** Clients for the current credentials, rebuilt when they change. */
  private bot?: { key: string; verifier: Pick<TeamsTokenVerifier, "verify">; tokens: Pick<TeamsTokenClient, "token"> }
  /** The bot each webhook was verified for, so parsing can't switch to a bot saved in between. */
  private readonly verified = new WeakMap<RawRequest, string>()
  /** "Add to Microsoft Teams" runs, encrypted in PostgreSQL so every replica sees the same run. */
  readonly setupRuns: SetupRuns = {
    get: async id => this.box.open<SharedRun>(setupPrefix + id, await this.store.getGatewayGrant(setupPrefix + id)) ?? undefined,
    update: (id, change) => this.store.updateGatewayGrant(setupPrefix + id, async raw => {
      const next = change(this.box.open<SharedRun>(setupPrefix + id, raw) ?? undefined)
      return next ? this.box.seal(setupPrefix + id, next) : null
    }),
    list: async () => (await this.store.listGatewayGrants(setupPrefix)).flatMap(({ key, encrypted }) => {
      const run = this.box.open<SharedRun>(key, encrypted)
      return run ? [{ id: key.slice(setupPrefix.length), run }] : []
    }),
  }

  constructor(
    teams: AppConfig["teams"], store: Store, config: AgentChatConfig, sessions: WorkspaceSessions,
    deps: AgentChatDeps = {}, private readonly fetcher: typeof fetch = fetch,
  ) {
    super(teamsDefinition, store, config, sessions, deps)
    this.provided = teams
    this.sessionSecret = config.sessionSecret
    this.messagingEndpoint = `${this.publicUrl}/hooks/teams/messages`
  }

  // Settings -----------------------------------------------------------------

  private decode(raw: string | null) {
    const settings = this.box.open<TeamsSettings>(settingsKey, raw)
    if (raw && !settings) throw new WorkspaceError("Could not decrypt Microsoft Teams settings. Check MOYAI_SESSION_SECRET.", 503)
    return settings
  }

  private async saved() {
    return this.decode(await this.store.getGatewayGrant(settingsKey))
  }

  /** The bot Moyai answers as now, or undefined when Teams isn't set up. */
  private async current() {
    const saved = await this.saved()
    // TEAMS_* bots keep their app ID as the installation, as before in-app setup.
    const bot = saved
      ? { installation: saved.installation, appId: saved.clientId, appPassword: saved.clientSecret,
        tenantId: saved.tenantId, allowedTenants: [saved.tenantId], key: saved.revision }
      : this.provided && { installation: this.provided.appId, ...this.provided, key: "env" }
    if (!bot) return undefined
    if (this.bot?.key !== bot.key) {
      const { appId, appPassword, tenantId } = bot
      this.bot = {
        key: bot.key,
        verifier: new TeamsTokenVerifier(appId, { fetch: this.fetcher }),
        tokens: new TeamsTokenClient({ appId, appPassword, tenantId }, { fetch: this.fetcher }),
      }
    }
    return { ...this.bot, installation: bot.installation, appId: bot.appId, allowedTenants: bot.allowedTenants }
  }

  override async currentInstallation() {
    return (await this.current())?.installation
  }

  /**
   * The bot's chat, where Teams offers to add the app first if the person doesn't have it. An app link
   * would need the org catalog ID, which Moyai doesn't have when an admin uploads the package.
   */
  override async openUrl() {
    const bot = await this.current()
    if (!bot) return undefined
    const url = new URL("https://teams.microsoft.com/l/chat/0/0")
    // With several allowed tenants, Teams has to use the one the person is signed in to.
    if (bot.allowedTenants.length === 1) url.searchParams.set("tenantId", bot.allowedTenants[0])
    url.searchParams.set("users", `28:${bot.appId}`)
    return url.href
  }

  async status(): Promise<TeamsStatus> {
    const [saved, openUrl] = await Promise.all([this.saved(), this.openUrl()])
    return {
      revision: saved?.revision ?? null, clientId: saved?.clientId, tenantId: saved?.tenantId,
      deployment: !saved && !!this.provided, endpoint: this.messagingEndpoint, openUrl,
    }
  }

  /**
   * Saves (after Microsoft issues a token for them) or, with null, removes the bot credentials.
   * `revision` must match the saved one. Same app and tenant keep links, so a new secret is a rotation.
   * `beforeStore` runs after verification and can throw to stop the write. `onStored` runs once the write has
   * committed, before the status is read back.
   */
  async save(revision: string | null, app: TeamsAppInput | null,
    hooks: { beforeStore?: () => Promise<unknown>; onStored?: () => void } = {}): Promise<TeamsStatus> {
    if (app) {
      assertWorkspaceEncryptionSecret(this.sessionSecret)
      const { clientId: appId, clientSecret: appPassword, tenantId } = app
      await new TeamsTokenClient({ appId, appPassword, tenantId }, { fetch: this.fetcher }).token().catch(() => {
        throw new WorkspaceError("Microsoft could not verify this bot. Check the tenant ID, app ID and secret value.")
      })
    }
    await hooks.beforeStore?.()
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const prior = this.decode(raw)
      if ((prior?.revision ?? null) !== revision) throw new WorkspaceError("Microsoft Teams settings changed. Refresh and try again.", 409)
      if (!app) return null
      const same = prior?.clientId === app.clientId && prior.tenantId === app.tenantId
      return this.box.seal(settingsKey, {
        ...app, installation: same ? prior.installation : randomUUID(), revision: randomUUID(),
      } satisfies TeamsSettings)
    })
    hooks.onStored?.()
    return this.status()
  }

  // Inbound ------------------------------------------------------------------

  /** Rejects every request while no bot is set up. */
  async verifyRequest(request: RawRequest) {
    const activity = readActivity(request.body)
    const bot = activity && await this.current()
    if (!activity || !bot) return false
    const header = request.headers.authorization
    if (!await bot.verifier.verify(Array.isArray(header) ? header[0] : header, activity)) return false
    this.verified.set(request, bot.installation)
    return true
  }

  /** Activities from tenants outside the allowed tenants are ignored. */
  async parseRequest(request: RawRequest): Promise<InboundEvent[]> {
    const activity = readActivity(request.body)
    if (!activity) return [{ type: "ignored", reason: "invalid_body" }]
    const bot = await this.current()
    if (!bot) return [{ type: "ignored", reason: "not_configured" }]
    // An admin replaced or disconnected the bot after this request was verified for the old one.
    if (this.verified.get(request) !== bot.installation) return [{ type: "ignored", reason: "installation_changed" }]
    const tenant = activityTenant(activity)
    if (bot.allowedTenants.length && (!tenant || !bot.allowedTenants.includes(tenant))) {
      return [{ type: "ignored", reason: "tenant_not_allowed" }]
    }
    const events = parseActivity(activity, bot.installation)
    // Replies must go to the regional URL that delivered the conversation, even after a restart.
    const serviceUrl = trustedServiceUrl(activity.serviceUrl)
    for (const event of events) {
      if (serviceUrl && event.type !== "ignored") {
        await this.rememberConversation<TeamsConversation>(event.type === "message" ? event.message.ref : event.ref, { serviceUrl })
      }
    }
    return events
  }

  // Outbound -----------------------------------------------------------------

  async sendReply(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    const response = await this.connector(ref, "POST", teamsActivity(reply), "send a message")
    const body = await response.json().catch(() => ({})) as { id?: unknown }
    return { ref, ...(typeof body.id === "string" && { messageId: body.id }) }
  }

  override async editReply(receipt: AgentChatReceipt, reply: AgentChatReply) {
    if (!receipt.messageId) return
    await this.connector(receipt.ref, "PUT", teamsActivity(reply), "update a message", `activities/${encodeURIComponent(receipt.messageId)}`)
  }

  override async showTyping(ref: ConversationRef) {
    await this.connector(ref, "POST", { type: "typing" }, "show typing")
  }

  /** Teams accepts the sender's Entra object ID here. A channel's members are looked up without its reply chain. */
  override async isMember(ref: ConversationRef, senderId: string) {
    try {
      await this.connector({ ...ref, thread: undefined }, "GET", undefined, "check membership", `members/${encodeURIComponent(senderId)}`)
      return true
    } catch (error) {
      if (error instanceof TeamsApiError && (error.status === 403 || error.status === 404)) return false
      throw error
    }
  }

  /** A 4xx (including 429) means the connector refused the activity. Timeouts, network errors and 5xx might have posted. */
  isRejected(error: unknown) {
    return error instanceof TeamsApiError && error.status >= 400 && error.status < 500 && error.status !== 408
  }

  /** Teams sends Retry-After with a 429; the next attempt waits at least that long. */
  override retryAfterMs(error: unknown) {
    return error instanceof TeamsApiError ? error.retryAfterMs : undefined
  }

  override rejectionMessage(error: unknown) {
    return error instanceof TeamsApiError && error.status !== 429
      ? "Microsoft Teams rejected the message. Check that the bot is still in this conversation."
      : undefined
  }

  /** One Bot Connector REST call into the conversation's reply chain. The bot token only goes to Microsoft hosts. */
  private async connector(ref: ConversationRef, method: string, body: object | undefined, action: string, resource = "activities") {
    const base = trustedServiceUrl((await this.recallConversation<TeamsConversation>(ref))?.serviceUrl)
    // A conversation from a bot that was since disconnected or replaced can't be answered.
    const bot = await this.current()
    if (!base || !bot || bot.installation !== ref.installation) throw new TeamsApiError(404, action)
    const conversation = encodeURIComponent(connectorConversation(ref))
    const path = `/v3/conversations/${conversation}/${resource}`
    // Nothing reached Teams if the bot token can't be fetched, so the send is safe to retry.
    const token = await bot.tokens.token().catch(error => {
      throw new UnpublishedDeliveryError(error instanceof Error ? error.message : "Microsoft sign-in failed for the Teams bot.", 503)
    })
    const response = await this.fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new TeamsApiError(response.status, action, retryAfter(response.headers.get("retry-after")))
    return response
  }
}
