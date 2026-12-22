import type { AgentChatCard, AgentChatMessage, AgentChatReply, ConversationRef, InboundEvent } from "../agentchat/types.js"

// Microsoft Teams wire format: Bot Framework activities in, activities and
// Adaptive Cards out. Pure functions, no I/O.

// The subset of a Bot Framework activity that Moyai reads.
export interface TeamsActivity {
  type?: string
  id?: string
  timestamp?: string
  serviceUrl?: string
  channelId?: string
  text?: string
  textFormat?: string
  replyToId?: string
  from?: { id?: string; name?: string; aadObjectId?: string }
  recipient?: { id?: string; name?: string }
  conversation?: { id?: string; conversationType?: string; tenantId?: string }
  channelData?: { tenant?: { id?: string } }
  entities?: { type?: string; text?: string; mentioned?: { id?: string } }[]
  attachments?: { contentType?: string; contentUrl?: string; name?: string }[]
  membersAdded?: { id?: string }[]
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
const htmlTag = /<\/?(?:p|div|br|b|i|u|s|strong|em|span|pre|code|ul|ol|li|a|blockquote|h[1-6])\b[^>]*>/i

/**
 * The prompt text of a Teams message. The bot's `<at>` mention is removed and
 * other mentions keep the person's name. Plain text is otherwise unchanged, so
 * `a < b` and code indentation survive. Only HTML text (`textFormat: "xml"`,
 * or real tags when the format is unmarked) has its tags and entities converted.
 */
export function teamsText(activity: TeamsActivity, botId: string | undefined) {
  let text = activity.text ?? ""
  for (const entity of activity.entities ?? []) {
    if (entity.type === "mention" && entity.mentioned?.id === botId && entity.text) text = text.split(entity.text).join("")
  }
  text = text.replace(/<at>([^<]*)<\/at>/g, "$1")
  // Teams' own format wins. Only an unmarked message is sniffed for HTML tags.
  const html = activity.textFormat ? activity.textFormat === "xml" : htmlTag.test(text)
  if (html) {
    text = text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|h[1-6]|pre|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => entities[name])
  }
  return text.trim()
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
    // Activity IDs are only unique within a conversation (including a channel's reply
    // chain); the shared loop keys dedupe and replies by message ID.
    id: `${activity.conversation?.id ?? ref.conversation}:${activity.id}`,
    ref,
    sender: { id: senderId, displayName: activity.from?.name, tenant: activityTenant(activity) },
    text: teamsText(activity, botId),
    mentioned,
    intent: ref.direct ? "dm" : mentioned ? "mention" : "reply",
    files: (activity.attachments ?? [])
      .filter(file => file.contentType === "application/vnd.microsoft.teams.file.download.info" && file.name)
      .map((file, index) => ({ id: `${activity.id}:${index}`, name: file.name })),
    receivedAt: Number.isFinite(parsed) ? parsed : now,
    ...(activity.recipient?.name && { botName: activity.recipient.name }),
  }
  return [{ type: "message", message }]
}

// Only Microsoft's connector hosts may receive the bot token.
const trustedHosts = [/\.botframework\.com$/, /\.trafficmanager\.net$/, /\.teams\.microsoft\.com$/, /\.botframework\.azure\.us$/]

/** The activity's service URL if it is an HTTPS Microsoft connector host, normalized without a trailing slash. */
export function trustedServiceUrl(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password) return
    if (!trustedHosts.some(host => host.test(url.hostname))) return
    return url.origin + url.pathname.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

const adaptiveCard = (body: unknown[], actions: unknown[] = []) => ({
  contentType: "application/vnd.microsoft.card.adaptive",
  content: {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    type: "AdaptiveCard",
    version: "1.4",
    body,
    ...(actions.length && { actions }),
  },
})

const textBlock = (value: string) => ({ type: "TextBlock", text: value, wrap: true })

/** Renders a neutral AgentChat card as a Teams Adaptive Card attachment. */
export function renderTeamsCard(card: AgentChatCard) {
  switch (card.kind) {
    case "signIn":
    case "link":
      return adaptiveCard([textBlock(card.text)], [{ type: "Action.OpenUrl", title: card.label, url: card.url }])
    case "picker":
      return adaptiveCard([
        textBlock(card.title),
        {
          type: "Input.ChoiceSet", id: "choice", value: card.selected,
          choices: card.options.map(option => ({ title: option.label, value: option.id })),
        },
      ], [{ type: "Action.Submit", title: "Save", data: { action: card.action } }])
    case "notice":
      return adaptiveCard([textBlock(card.text)])
  }
}

/** A Bot Framework message activity for a reply. Slack-native blocks are ignored. */
export function teamsActivity(reply: AgentChatReply) {
  // A card carries its own text; the plain text becomes the notification summary.
  if (reply.card) return { type: "message", summary: reply.text, attachments: [renderTeamsCard(reply.card)] }
  return { type: "message", text: reply.text, textFormat: "markdown" }
}
