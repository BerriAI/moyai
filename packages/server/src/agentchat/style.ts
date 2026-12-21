import { slackReplyStyle } from "../slack/style.js"
import { teamsReplyStyle } from "../teams/style.js"
import type { ChatSurfaceId } from "./types.js"

export interface ReplyContext {
  delivery: "dm" | "thread"
  channel?: string
  threadTs?: string
  ts?: string
}

const styles: Partial<Record<ChatSurfaceId, (context: ReplyContext) => string[]>> = {
  slack: slackReplyStyle,
  teams: teamsReplyStyle,
}

/** Surface-specific reply rules appended after the shared chat instructions. */
export function chatReplyStyle(kind: string, context: ReplyContext): string[] {
  return styles[kind as ChatSurfaceId]?.(context) ?? []
}
