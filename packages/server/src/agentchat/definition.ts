import type { ChatSurfaceId } from "./types.js"

// Kept free of runtime imports: the runtime reads definitions through
// agentchat/surfaces.ts without loading any surface implementation.

/** Facts passed to a surface's reply rules for one turn. */
export interface ReplyContext {
  delivery: "dm" | "thread"
  channel?: string
  threadTs?: string
  ts?: string
}

/**
 * The static half of a surface: what it is called, what it can do, and how the
 * agent should write there. Lives in `<surface>/definition.ts` and is listed in
 * `agentchat/surfaces.ts`, so the runtime can read it without starting the surface.
 */
export interface AgentChatDefinition {
  id: ChatSurfaceId
  /** Shown to people, for example "Microsoft Teams". */
  displayName: string
  /**
   * Turns from this surface arrive with the sender's own linked login, so admission keeps
   * that login instead of taking a queued one as a web turn does.
   */
  senderLogin?: boolean
  /** A scheduled wake that reports here may carry one connector's grant for its owner. */
  connectorWakes?: boolean
  capabilities: {
    /** Can show a message to one person inside a shared conversation. */
    ephemeral: boolean
    /** How progress shows while a turn runs. "typing" calls showTyping on a timer. */
    threadStatus: "native" | "typing" | "none"
    editMessages: boolean
  }
  /** Platform rules appended after the shared chat instructions, for example its markup. */
  replyStyle(context: ReplyContext): string[]
}

export const defineChatSurface = <const T extends AgentChatDefinition>(definition: T) => definition
