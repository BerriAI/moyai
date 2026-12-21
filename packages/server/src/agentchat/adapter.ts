import type {
  AgentChatCard, AgentChatReceipt, AgentChatReply, AgentChatSender, ChatSurfaceId, ConversationRef, InboundEvent,
  RawRequest, RawResponse,
} from "./types.js"

export interface AgentChatCapabilities {
  /** Can show a message to one person inside a shared conversation. */
  ephemeral: boolean
  /** How progress is shown while a turn runs. */
  threadStatus: "native" | "typing" | "none"
  editMessages: boolean
}

/**
 * How a surface tells a rejected send (safe to retry) from an uncertain one
 * (might have been delivered). Used by the shared deliver-once ledger.
 */
export interface AgentChatDeliveryPolicy {
  /** Shown in errors, for example "Slack". */
  name: string
  rejected(error: unknown): boolean
  /** A friendlier error for a rejection, or undefined to rethrow the original. */
  rejection?(error: unknown): string | undefined
}

/** Outbound half of a chat surface: everything the shared layer needs to talk back. */
export interface AgentChatAdapter {
  readonly id: ChatSurfaceId
  readonly displayName: string
  readonly capabilities: AgentChatCapabilities
  readonly delivery: AgentChatDeliveryPolicy
  send(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt>
  update?(receipt: AgentChatReceipt, reply: AgentChatReply): Promise<void>
  setStatus?(ref: ConversationRef, status: string | undefined): Promise<void>
  mention(sender: Pick<AgentChatSender, "id" | "displayName">): string
  renderCard(card: AgentChatCard): unknown
}

/** Inbound half: verify a platform webhook and turn it into neutral events. */
export interface AgentChatReceiver {
  verify(request: RawRequest): Promise<boolean>
  parse(request: RawRequest): Promise<InboundEvent[]>
  ack(events: InboundEvent[]): RawResponse
}
