import { slackDefinition } from "../slack/definition.js"
import { teamsDefinition } from "../teams/definition.js"
import type { AgentChatDefinition, ReplyContext } from "./definition.js"
import type { ChatSurfaceId } from "./types.js"

/**
 * Every AgentChat surface Moyai knows about. Register a new surface here with
 * its definition; the type forces one entry per ID in `chatSurfaceIds`.
 */
export const chatSurfaces: Record<ChatSurfaceId, AgentChatDefinition> = {
  slack: slackDefinition,
  teams: teamsDefinition,
}

/** Surface-specific reply rules appended after the shared chat instructions. */
export function chatReplyStyle(kind: string, context: ReplyContext): string[] {
  return chatSurfaces[kind as ChatSurfaceId]?.replyStyle(context) ?? []
}
