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

/** The definition of the surface a turn's source came from, if it came from one. */
export function chatSurface(source: unknown): AgentChatDefinition | undefined {
  const kind = source && typeof source === "object" && "kind" in source ? source.kind : undefined
  return typeof kind === "string" && Object.hasOwn(chatSurfaces, kind) ? chatSurfaces[kind as ChatSurfaceId] : undefined
}

/** Surface-specific reply rules appended after the shared chat instructions. */
export function chatReplyStyle(kind: string, context: ReplyContext): string[] {
  return chatSurfaces[kind as ChatSurfaceId]?.replyStyle(context) ?? []
}

/** The continuation of whichever surface started the turn, if any did. */
export async function chatContinuation(...args: Parameters<NonNullable<AgentChatDefinition["continuation"]>>) {
  for (const surface of Object.values(chatSurfaces)) {
    const continuation = await surface.continuation?.(...args)
    if (continuation) return continuation
  }
}
