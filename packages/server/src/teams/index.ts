import { AgentChatSurface, type AgentChatConfig, type AgentChatDeps } from "../agentchat/surface.js"
import { UnpublishedDeliveryError } from "../agentchat/delivery.js"
import type { AgentChatReceipt, AgentChatReply, ConversationRef, InboundEvent, RawRequest } from "../agentchat/types.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { WorkspaceSessions } from "../workspace/messages.js"
import {
  activityTenant, connectorConversation, parseActivity, readActivity, teamsActivity, trustedServiceUrl,
} from "./activity.js"
import { TeamsTokenClient, TeamsTokenVerifier } from "./auth.js"
import { teamsDefinition } from "./definition.js"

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

/**
 * Microsoft Teams on AgentChat, through the Bot Framework connector.
 *
 * Inbound: Bot Framework activities, authenticated by their JWT (auth.ts) and
 * parsed into neutral messages (activity.ts). Outbound: Connector REST calls.
 * Everything else (linking, sessions, typing, replies, approvals) is the
 * shared AgentChat loop.
 */
export class TeamsChat extends AgentChatSurface {
  /** One Azure Bot registration is one installation: its app ID. */
  readonly installation: string
  private readonly verifier: Pick<TeamsTokenVerifier, "verify">
  private readonly tokens: Pick<TeamsTokenClient, "token">
  private readonly allowedTenants: readonly string[]

  constructor(
    teams: NonNullable<AppConfig["teams"]>, store: Store, config: AgentChatConfig, sessions: WorkspaceSessions,
    deps: AgentChatDeps = {}, private readonly fetcher: typeof fetch = fetch,
  ) {
    super(teamsDefinition, store, config, sessions, deps)
    this.installation = teams.appId
    this.allowedTenants = teams.allowedTenants
    this.verifier = new TeamsTokenVerifier(teams.appId, { fetch: fetcher })
    this.tokens = new TeamsTokenClient(teams, { fetch: fetcher })
  }

  // Inbound ------------------------------------------------------------------

  async verifyRequest(request: RawRequest) {
    const activity = readActivity(request.body)
    if (!activity) return false
    const header = request.headers.authorization
    return this.verifier.verify(Array.isArray(header) ? header[0] : header, activity)
  }

  /** Activities from tenants outside `allowedTenants` are ignored. */
  async parseRequest(request: RawRequest): Promise<InboundEvent[]> {
    const activity = readActivity(request.body)
    if (!activity) return [{ type: "ignored", reason: "invalid_body" }]
    const tenant = activityTenant(activity)
    if (this.allowedTenants.length && (!tenant || !this.allowedTenants.includes(tenant))) {
      return [{ type: "ignored", reason: "tenant_not_allowed" }]
    }
    const events = parseActivity(activity, this.installation)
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
    await this.connector(receipt.ref, "PUT", teamsActivity(reply), "update a message", receipt.messageId)
  }

  override async showTyping(ref: ConversationRef) {
    await this.connector(ref, "POST", { type: "typing" }, "show typing")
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
  private async connector(ref: ConversationRef, method: string, body: object, action: string, activityId?: string) {
    const base = trustedServiceUrl((await this.recallConversation<TeamsConversation>(ref))?.serviceUrl)
    if (!base) throw new TeamsApiError(404, action)
    const conversation = encodeURIComponent(connectorConversation(ref))
    const path = `/v3/conversations/${conversation}/activities${activityId ? `/${encodeURIComponent(activityId)}` : ""}`
    // Nothing reached Teams if the bot token can't be fetched, so the send is safe to retry.
    const token = await this.tokens.token().catch(error => {
      throw new UnpublishedDeliveryError(error instanceof Error ? error.message : "Microsoft sign-in failed for the Teams bot.", 503)
    })
    const response = await this.fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new TeamsApiError(response.status, action, retryAfter(response.headers.get("retry-after")))
    return response
  }
}
