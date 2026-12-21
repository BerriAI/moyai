// AgentChat is Moyai's chat layer. These types are platform neutral: a chat
// surface (Slack, Microsoft Teams, ...) translates its own events and layouts
// to and from them in an adapter, and everything above the adapter is shared.

export const chatSurfaceIds = ["slack", "teams"] as const
export type ChatSurfaceId = typeof chatSurfaceIds[number]

export function isChatSurfaceId(value: unknown): value is ChatSurfaceId {
  return typeof value === "string" && (chatSurfaceIds as readonly string[]).includes(value)
}

/** Stable address of a conversation. Only the owning adapter interprets the fields. */
export interface ConversationRef {
  surface: ChatSurfaceId
  /** Slack team ID; Teams `${tenantId}:${botAppId}`. */
  installation: string
  /** Slack channel ID; Teams conversation ID without its `;messageid=` suffix. */
  conversation: string
  /** Slack thread_ts; Teams root message ID of a channel reply chain. */
  thread?: string
  /** A one-to-one conversation with the bot. */
  direct: boolean
}

export interface AgentChatSender {
  id: string
  displayName?: string
  tenant?: string
}

export interface AgentChatFile {
  id: string
  name?: string
  mimeType?: string
  url?: string
}

export interface AgentChatMessage {
  /** Dedupe key: Slack ts, Teams activity ID. */
  id: string
  ref: ConversationRef
  sender: AgentChatSender
  /** Text with the bot's own mention removed. */
  text: string
  mentioned: boolean
  intent: "mention" | "reply" | "dm"
  files: AgentChatFile[]
  receivedAt: number
}

/** Platform-neutral rich content. Each adapter renders it natively (Block Kit, Adaptive Cards). */
export type AgentChatCard =
  | { kind: "signIn"; text: string; url: string; label: string; nonce: string }
  | { kind: "picker"; title: string; action: string; options: { id: string; label: string }[]; selected?: string }
  | { kind: "notice"; text: string }
  | { kind: "link"; text: string; url: string; label: string }

export interface AgentChatReply {
  /** Plain fallback text. Always present so every surface can show something. */
  text: string
  card?: AgentChatCard
  /**
   * A layout native to the surface that produced it, such as Slack Block Kit
   * built by a Slack command. Only that surface's adapter renders it.
   */
  blocks?: readonly unknown[]
}

export interface AgentChatReceipt {
  ref: ConversationRef
  messageId?: string
}

export interface RawRequest {
  headers: Readonly<Record<string, string | string[] | undefined>>
  body: Buffer | string
}

export interface RawResponse {
  status: number
  body?: unknown
}

export type InboundEvent =
  | { type: "message"; message: AgentChatMessage }
  | { type: "install" | "uninstall"; ref: ConversationRef; sender?: AgentChatSender }
  | { type: "ignored"; reason: string }
