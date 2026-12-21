import type { AgentChatMessage, ConversationRef, InboundEvent } from "../agentchat/types.js"

// The subset of a Bot Framework activity that Moyai reads.
export interface TeamsActivity {
  type?: string
  id?: string
  timestamp?: string
  serviceUrl?: string
  channelId?: string
  text?: string
  replyToId?: string
  from?: { id?: string; name?: string; aadObjectId?: string }
  recipient?: { id?: string; name?: string }
  conversation?: { id?: string; conversationType?: string; tenantId?: string }
  channelData?: { tenant?: { id?: string } }
  entities?: { type?: string; text?: string; mentioned?: { id?: string } }[]
  attachments?: { contentType?: string; contentUrl?: string; name?: string }[]
  membersAdded?: { id?: string }[]
}

export interface TeamsInbound {
  activity: TeamsActivity
  events: InboundEvent[]
}

const threadSuffix = ";messageid="

export function readActivity(body: Buffer | string | object): TeamsActivity | undefined {
  try {
    const value: unknown = typeof body === "string" || Buffer.isBuffer(body) ? JSON.parse(body.toString()) : body
    return value && typeof value === "object" && !Array.isArray(value) ? value as TeamsActivity : undefined
  } catch {
    return undefined
  }
}

export function activityTenant(activity: TeamsActivity) {
  return activity.conversation?.tenantId ?? activity.channelData?.tenant?.id
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " }

/** Teams sends HTML-ish text: drop the bot's `<at>` mention and simple tags. */
export function teamsText(activity: TeamsActivity, botId: string | undefined) {
  let text = activity.text ?? ""
  for (const entity of activity.entities ?? []) {
    if (entity.type === "mention" && entity.mentioned?.id === botId && entity.text) text = text.split(entity.text).join(" ")
  }
  return text
    .replace(/<at>[^<]*<\/at>/g, match => match.slice(4, -5))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => entities[name])
    .replace(/[ \t]+/g, " ")
    .trim()
}

/**
 * Where a reply goes. In a channel, a top-level post starts a reply chain
 * whose ID is the post's own activity ID. Replies carry it after `;messageid=`.
 */
export function teamsRef(activity: TeamsActivity, installation: string): ConversationRef | undefined {
  const id = activity.conversation?.id
  if (!id) return
  const [conversation, suffix] = id.split(threadSuffix)
  const type = activity.conversation?.conversationType
  const direct = type === "personal"
  const thread = type === "channel" ? suffix || activity.replyToId || activity.id : undefined
  return { surface: "teams", installation, conversation, direct, ...(thread && { thread }) }
}

/** The Bot Connector conversation ID that posts into a ref's reply chain. */
export function connectorConversation(ref: ConversationRef) {
  return ref.thread ? `${ref.conversation}${threadSuffix}${ref.thread}` : ref.conversation
}

/** Turns one activity into neutral events. Pure: no I/O. */
export function parseActivity(activity: TeamsActivity, installation: string, now = Date.now()): InboundEvent[] {
  const botId = activity.recipient?.id
  const ref = teamsRef(activity, installation)
  if (!ref) return [{ type: "ignored", reason: "no_conversation" }]
  if (activity.type === "conversationUpdate") {
    const added = activity.membersAdded?.some(member => member.id === botId)
    return [added ? { type: "install", ref } : { type: "ignored", reason: "conversation_update" }]
  }
  if (activity.type !== "message") return [{ type: "ignored", reason: `activity_${activity.type ?? "unknown"}` }]
  // Microsoft Entra object IDs are stable across chats; `from.id` is per bot.
  const senderId = activity.from?.aadObjectId?.toLowerCase()
  if (!senderId || !activity.id) return [{ type: "ignored", reason: "no_sender" }]
  if (activity.from?.id && activity.from.id === botId) return [{ type: "ignored", reason: "own_message" }]
  const mentioned = (activity.entities ?? []).some(entity => entity.type === "mention" && entity.mentioned?.id === botId)
  const parsed = Date.parse(activity.timestamp ?? "")
  const message: AgentChatMessage = {
    id: activity.id,
    ref,
    sender: { id: senderId, displayName: activity.from?.name, tenant: activityTenant(activity) },
    text: teamsText(activity, botId),
    mentioned,
    intent: ref.direct ? "dm" : mentioned ? "mention" : "reply",
    files: (activity.attachments ?? [])
      .filter(file => file.contentType === "application/vnd.microsoft.teams.file.download.info" && file.name)
      .map((file, index) => ({ id: `${activity.id}:${index}`, name: file.name })),
    receivedAt: Number.isFinite(parsed) ? parsed : now,
  }
  return [{ type: "message", message }]
}
