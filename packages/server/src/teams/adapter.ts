import type { AgentChatAdapter, AgentChatDeliveryPolicy, AgentChatReceiver } from "../agentchat/adapter.js"
import type {
  AgentChatCard, AgentChatReceipt, AgentChatReply, AgentChatSender, ConversationRef, InboundEvent, RawRequest, RawResponse,
} from "../agentchat/types.js"
import { activityTenant, connectorConversation, parseActivity, readActivity } from "./activity.js"
import type { TeamsTokenVerifier } from "./auth.js"
import { renderTeamsCard, teamsActivity } from "./cards.js"
import { TeamsApiError, type TeamsConnector } from "./connector.js"
import type { TeamsReferences } from "./references.js"

export const teamsDeliveryPolicy: AgentChatDeliveryPolicy = {
  name: "Microsoft Teams",
  // A 4xx (including 429) means the connector refused the activity, so nothing was posted.
  // Timeouts, network errors and 5xx might have posted.
  rejected: error => error instanceof TeamsApiError && error.status >= 400 && error.status < 500 && error.status !== 408,
  rejection: error => error instanceof TeamsApiError && error.status !== 429
    ? "Microsoft Teams rejected the message. Check that the bot is still in this conversation."
    : undefined,
}

function header(request: RawRequest, name: string) {
  const value = request.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** Microsoft Teams through the Bot Framework connector. */
export class TeamsAdapter implements AgentChatAdapter, AgentChatReceiver {
  readonly id = "teams" as const
  readonly displayName = "Microsoft Teams"
  readonly capabilities = { ephemeral: false, threadStatus: "typing", editMessages: true } as const
  readonly delivery = teamsDeliveryPolicy

  constructor(
    /** Moyai treats one Teams bot registration as one installation: its app ID. */
    readonly installation: string,
    private readonly verifier: Pick<TeamsTokenVerifier, "verify">,
    private readonly connector: TeamsConnector,
    private readonly references: TeamsReferences,
    private readonly allowedTenants: readonly string[] = [],
  ) {}

  async verify(request: RawRequest) {
    const activity = readActivity(request.body)
    if (!activity) return false
    return this.verifier.verify(header(request, "authorization"), activity)
  }

  /** Neutral events for a verified request. Activities from other tenants are ignored. */
  async parse(request: RawRequest): Promise<InboundEvent[]> {
    const activity = readActivity(request.body)
    if (!activity) return [{ type: "ignored", reason: "invalid_body" }]
    const tenant = activityTenant(activity)
    if (this.allowedTenants.length && (!tenant || !this.allowedTenants.includes(tenant))) {
      return [{ type: "ignored", reason: "tenant_not_allowed" }]
    }
    return parseActivity(activity, this.installation)
  }

  ack(): RawResponse {
    // The connector only needs a fast 2xx; replies are sent separately.
    return { status: 200, body: {} }
  }

  private async target(ref: ConversationRef) {
    const serviceUrl = await this.references.serviceUrl(ref)
    if (!serviceUrl) throw new TeamsApiError(404, "find this conversation")
    return { serviceUrl, conversation: connectorConversation(ref) }
  }

  async send(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    const { serviceUrl, conversation } = await this.target(ref)
    const messageId = await this.connector.send(serviceUrl, conversation, teamsActivity(reply))
    return { ref, ...(messageId && { messageId }) }
  }

  async update(receipt: AgentChatReceipt, reply: AgentChatReply) {
    if (!receipt.messageId) return
    const { serviceUrl, conversation } = await this.target(receipt.ref)
    await this.connector.update(serviceUrl, conversation, receipt.messageId, teamsActivity(reply))
  }

  async setStatus(ref: ConversationRef, status: string | undefined) {
    if (!status) return
    const { serviceUrl, conversation } = await this.target(ref)
    await this.connector.typing(serviceUrl, conversation)
  }

  mention(sender: Pick<AgentChatSender, "id" | "displayName">) {
    return sender.displayName ?? "you"
  }

  renderCard(card: AgentChatCard) {
    return renderTeamsCard(card)
  }
}
