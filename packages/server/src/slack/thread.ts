import { SlackFileRef, type SlackShareRef, type SlackThreadMessage } from "@moyai/shared"
import type { ConversationsHistoryResponse, ConversationsMembersResponse, ConversationsRepliesResponse, UsersInfoResponse, WebClient } from "@slack/web-api"
import type { Store } from "../db/store.js"
import { type SecretBox, WorkspaceError, type WorkspaceMessages } from "../workspace/messages.js"
import { SlackAccessDenied } from "./denial.js"
import { avatarOrigins } from "./files.js"

export interface SlackThread {
  installation: string
  workspaceId: string
  channel: string
  threadTs?: string
  senderId: string
  /** The message that opened the conversation. Unset when the session began elsewhere and was synced here. */
  openingTs?: string
}

function threadKey(installation: string, channel: string, threadTs: string) {
  return `slack:thread:${installation}:${channel}:${threadTs}`
}

// Slack also sends message_changed when it unfurls a link.
export function textChanged(message: object, previous: unknown) {
  if (previous && typeof previous === "object" && "text" in previous && "text" in message) {
    return message.text !== previous.text
  }
  return "edited" in message && Boolean(message.edited)
}

// A reverse index only. The encrypted sender and conversation grants still decide
// access. No message text from other participants is copied into session events.
export class SlackThreadEvents {
  constructor(private readonly store: Store, private readonly box: SecretBox, private readonly messages: WorkspaceMessages) {}

  async watch(installation: string, channel: string, threadTs: string, sessionId: string, senderId: string) {
    const key = threadKey(installation, channel, threadTs)
    await this.store.updateGatewayGrant(key, async raw => {
      const senders = this.box.open<Record<string, string>>(key, raw) ?? {}
      return senders[sessionId] === senderId ? raw : this.box.seal(key, { ...senders, [sessionId]: senderId })
    })
  }

  private async subscribers(installation: string, channel: string, threadTs: string) {
    const key = threadKey(installation, channel, threadTs)
    const senders = this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key))
    const ids = new Set<string>()
    for (const [id, sender] of Object.entries(senders ?? {})) {
      const session = await this.store.getSession(id)
      if (session && session.status !== "archived" &&
          await this.messages.ownsConversation(installation, sender, `${channel}:${threadTs}`, session)) ids.add(id)
    }
    return ids
  }

  async active(installation: string, channel: string, threadTs: string) {
    return (await this.subscribers(installation, channel, threadTs)).size > 0
  }

  async owner(installation: string, channel: string, threadTs: string) {
    const key = threadKey(installation, channel, threadTs)
    const senders = this.box.open<Record<string, string>>(key, await this.store.getGatewayGrant(key)) ?? {}
    for (const [id, senderId] of Object.entries(senders)) {
      const session = await this.store.getSession(id)
      if (session && session.status !== "archived" &&
          await this.messages.ownsConversation(installation, senderId, `${channel}:${threadTs}`, session)) {
        return { senderId, userId: session.userId, teamId: session.teamId }
      }
    }
    // Threads created before the timeline have only a sender-scoped binding.
    // Prefer a current binding. If the only owner unlinked, keep the thread
    // reserved for them instead of handing their work to the next speaker.
    const prefix = `slack:conversation:${installation}:`
    const suffix = `:${channel}:${threadTs}`
    let first
    for (const row of await this.store.listGatewayGrants(prefix, suffix)) {
      const binding = this.box.open<{ id: string }>(row.key, row.encrypted)
      const session = binding && await this.store.getSession(binding.id)
      const senderId = row.key.slice(prefix.length).split(":")[0]
      if (!session || session.status === "archived" || row.key !== prefix + senderId + ":" + session.userId + suffix) continue
      const active = await this.messages.ownsConversation(installation, senderId, `${channel}:${threadTs}`, session)
      if (!first || (active && !first.active) || (active === first.active && session.createdAt < first.createdAt)) {
        first = { senderId, userId: session.userId, teamId: session.teamId, createdAt: session.createdAt, active }
      }
    }
    return first
  }

  async record(installation: string, event: Record<string, unknown>, eventId: string) {
    if (event.type !== "message" || typeof event.channel !== "string") return
    const deleted = event.subtype === "message_deleted"
    const message = deleted ? event.previous_message : event.subtype === "message_changed" ? event.message : event
    if (!message || typeof message !== "object" || !("ts" in message) || typeof message.ts !== "string") return
    const ts = message.ts
    const threadTs = "thread_ts" in message ? message.thread_ts : ts
    if (typeof threadTs !== "string") return
    const invalidate = deleted || (event.subtype === "message_changed" && textChanged(message, event.previous_message))
    if (event.channel_type === "im" || event.channel.startsWith("D")) {
      // DMs have a sender binding but no thread subscribers. Never copy DM activity into the timeline.
      if (!invalidate || !("user" in message) || typeof message.user !== "string") return
      const sender = await this.messages.profile(installation, message.user)
      if (!sender) return
      const conversations = threadTs === ts ? [`${event.channel}:${threadTs}`, event.channel] : [`${event.channel}:${threadTs}`]
      const seen = new Set<string>()
      for (const conversation of conversations) {
        const session = await this.messages.conversationSession(installation, message.user, sender.account.userId, conversation)
        if (!session || seen.has(session.id) || session.teamId !== sender.account.teamId) continue
        seen.add(session.id)
        await this.store.clearSlackPreview(session.id, ts)
      }
      return
    }
    const key = threadKey(installation, event.channel, threadTs)
    const ids = await this.subscribers(installation, event.channel, threadTs)
    if (!ids.size) return
    // Commit the receipt and all session cursors together before acknowledging
    // Slack. A retry on another replica cannot duplicate or lose an update.
    await this.store.updateGatewayGrant(key, async (raw, tx) => {
      if (!await tx.recordWebhookDelivery(`slack:thread:${installation}:${eventId}`, "slack")) return raw
      for (const id of ids) {
        const session = await tx.getSession(id, "update")
        if (!session || session.status === "archived") continue
        await tx.appendEvent(id, null, "conversation_changed", { ts, ...(deleted && { deleted: true }) })
        if (invalidate) await tx.clearSlackPreview(id, ts)
      }
      return raw
    })
  }
}

export function isLocalTeammate(user: NonNullable<UsersInfoResponse["user"]>, workspaceId: string) {
  return user.team_id === workspaceId && user.id !== "USLACKBOT" && !user.deleted && !user.is_stranger
    && !user.is_restricted && !user.is_ultra_restricted && !user.is_bot && !user.is_app_user
}

export async function localTeammate(client: WebClient, workspaceId: string, id: string) {
  const { user } = await client.users.info({ user: id })
  return user?.id === id && isLocalTeammate(user, workspaceId)
}

export async function checkMembership(client: WebClient, channel: string, ...senderIds: [string, ...string[]]) {
  const missing = new Set(senderIds)
  const seen = new Set<string>()
  const pages: AsyncIterable<ConversationsMembersResponse> = client.paginate("conversations.members", { channel, limit: 200 })
  for await (const page of pages) {
    if (!page.ok) break
    for (const id of page.members ?? []) missing.delete(id)
    if (!missing.size) return
    const cursor = page.response_metadata?.next_cursor
    if (!cursor || seen.has(cursor)) break
    seen.add(cursor)
  }
  throw new SlackAccessDenied("channel_access_denied", "Slack channel access is unavailable.", "requester_not_in_channel")
}

type SlackMessage = NonNullable<(ConversationsHistoryResponse | ConversationsRepliesResponse)["messages"]>[number]

// Slack may return has_more without a cursor. Keep the raw page boundary
// even when tombstones or asides leave no visible messages.
export function pageInfo(page: ConversationsHistoryResponse | ConversationsRepliesResponse) {
  return {
    nextCursor: page.response_metadata?.next_cursor || undefined,
    partial: page.has_more === true,
    lastTs: page.messages?.at(-1)?.ts,
  }
}

// Signed events and history can include private file URLs, thumbnails and
// snippets. Pass only references. Resolve the original only after checking access.
export function slackFiles(value: unknown): SlackFileRef[] {
  if (!Array.isArray(value)) return []
  const files = new Map<string, SlackFileRef>()
  for (const item of value) {
    const ref = SlackFileRef.safeParse(item)
    if (ref.success) files.set(ref.data.id, ref.data)
  }
  return [...files.values()]
}

// A shared or forwarded message arrives as an attachment, not text. Pass only the
// permalink and quoted text; the agent reads the linked thread itself when it matters.
const shareLimit = 5
const shareTextLimit = 500
const shareUrlLimit = 600
const shareAuthorLimit = 120
export function slackShares(value: unknown): SlackShareRef[] {
  if (!Array.isArray(value)) return []
  const shares: SlackShareRef[] = []
  for (const item of value) {
    if (shares.length >= shareLimit) break
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    // A URL cannot be truncated without breaking it; an oversized one is dropped.
    const url = [record.from_url, record.original_url, record.title_link]
      .find((link): link is string => typeof link === "string" && /^https:\/\//.test(link) && link.length <= shareUrlLimit)
    const raw = typeof record.text === "string" && record.text.trim() ? record.text
      : typeof record.fallback === "string" ? record.fallback : ""
    const text = raw.trim()
    const author = (typeof record.author_name === "string" && record.author_name
      ? record.author_name : typeof record.author_subname === "string" ? record.author_subname : "").slice(0, shareAuthorLimit)
    if (!url && !text) continue
    shares.push({
      ...(url && { url }),
      ...(author && { author }),
      ...(text && { text: text.length > shareTextLimit ? `${text.slice(0, shareTextLimit)}…` : text }),
    })
  }
  return shares
}

export function threadMessage(message: SlackMessage, botUserId: string): SlackThreadMessage | undefined {
  if (!message.ts || !/^\d{1,11}(?:\.\d+)?$/.test(message.ts) || ("hidden" in message && message.hidden)) return
  if ("subtype" in message && (message.subtype === "message_deleted" || message.subtype === "tombstone")) return
  const files = slackFiles(message.files)
  const shares = slackShares(message.attachments)
  // Slack can return a visible filename without a downloadable file ID.
  const text = message.text?.trim() || message.files?.flatMap(file =>
    !file?.id && file?.name ? [file.name] : []).join(", ") || ""
  if ((!text && !files.length && !shares.length) || /^(?:!aside|\(aside\))/i.test(text)) return
  const senderId = message.user ?? message.bot_id ?? ""
  const username = "username" in message && typeof message.username === "string" ? message.username.trim() || undefined : undefined
  const author = username ?? message.bot_profile?.name ?? (senderId === botUserId ? "Moyai" : senderId || "Unknown")
  return { ts: message.ts, senderId, author, text, ...(files.length && { files }), ...(shares.length && { shares }),
    ...(message.edited && { edited: true }), ...(message.bot_id && { bot: true }) }
}

// Anyone who can post through a bot picks its picture, so only show ones Slack hosts for a profile.
function postedAvatar(message: SlackMessage) {
  const icons = "icons" in message ? message.icons as Record<string, string | undefined> | undefined : undefined
  const url = icons?.image_72 ?? icons?.image_64 ?? icons?.image_48 ?? icons?.image_36
  return url && URL.canParse(url) && avatarOrigins.has(new URL(url).origin) ? url : undefined
}

export async function replyPage(
  client: WebClient, channel: string, threadTs: string, botUserId: string,
  cursor?: string, latest?: string, oldest?: string,
) {
  const result = await client.conversations.replies({
    channel, ts: threadTs, oldest, latest, inclusive: Boolean(oldest), limit: 200, cursor,
  })
  if (!result.ok) throw new WorkspaceError("Couldn’t load the Slack thread.", 502)
  const messages: SlackThreadMessage[] = []
  // Kept apart from the messages, which also become the model's context.
  const avatars = new Map<string, string>()
  for (const message of result.messages ?? []) {
    if (message.thread_ts && message.thread_ts !== threadTs) continue
    const item = threadMessage(message, botUserId)
    if (!item || (latest && Number(item.ts) >= Number(latest)) || (oldest && Number(item.ts) < Number(oldest))) continue
    messages.push(item)
    const avatar = postedAvatar(message)
    if (avatar) avatars.set(item.ts, avatar)
  }
  return { messages, avatars, ...pageInfo(result) }
}

// Return partial history and a continuation before one slow scan monopolizes a turn.
export const historyReadMs = 6_000
const historyMaxChars = 12_000
const historyMaxMessageChars = 2_000

// Slack pages oldest first. Keep the newest context that fits, while leaving
// older messages available by timestamp through the same paged reader.
// A request that waited for `waited` to link starts late, so it also reads
// what was sent after it. Slack stays the only record of those messages.
export async function slackThreadContext(
  client: WebClient, channel: string, threadTs: string, messageTs: string, botUserId: string, waited?: string,
) {
  const messages = new Map<string, SlackThreadMessage>()
  const seen = new Set<string>()
  let chars = 0
  let cursor: string | undefined
  let partial = false
  const deadline = Date.now() + historyReadMs
  const add = (message: SlackThreadMessage) => {
    const { ts, text } = message
    if (messages.has(ts) || ts === messageTs) return
    const truncated = text.length > historyMaxMessageChars
    let trimmed = truncated
    let entry: SlackThreadMessage = { ...message, text: truncated ? `${text.slice(0, historyMaxMessageChars)}…` : text }
    // Shares count against the same per-message budget so one message's
    // attachments cannot evict the rest of the thread context.
    while (entry.shares?.length && JSON.stringify(entry).length > historyMaxMessageChars) {
      const shares = entry.shares.slice(0, -1)
      entry = { ...entry }
      if (shares.length) entry.shares = shares
      else delete entry.shares
      trimmed = true
    }
    messages.set(ts, entry)
    chars += JSON.stringify(entry).length + 1
    partial ||= trimmed
    while (chars > historyMaxChars && messages.size > 1) {
      const [oldest, removed] = messages.entries().next().value!
      messages.delete(oldest)
      chars -= JSON.stringify(removed).length + 1
      partial = true
    }
  }
  try {
    do {
      const page = await replyPage(client, channel, threadTs, botUserId, cursor, messageTs)
      page.messages.forEach(add)
      cursor = page.nextCursor
      if (!cursor || seen.has(cursor) || Date.now() >= deadline) {
        partial ||= page.partial || !!cursor
        break
      }
      seen.add(cursor)
    } while (true)
  } catch {
    partial = true
  }
  // The later messages are one page read from the request itself, so a long or
  // failed scan of the earlier thread cannot leave them out.
  if (waited) {
    const later = await replyPage(client, channel, threadTs, botUserId, undefined, undefined, messageTs).catch(() => undefined)
    later?.messages.forEach(add)
    partial ||= !later || later.partial
  }
  if (!messages.size && !partial) return
  if (!messages.size) return `${waited ? "Other" : "Earlier"} Slack messages unavailable.`
  const names = new Map<string, Promise<string>>()
  for (const { senderId, author, bot } of messages.values()) {
    if (!senderId || bot || senderId !== author || names.has(senderId)) continue
    names.set(senderId, client.users.info({ user: senderId }).then(({ user }) =>
      user?.profile?.display_name || user?.real_name || user?.name || senderId,
    ).catch(() => senderId))
  }
  // An app can post under the sender's ID. Only what they typed after the request adds to it.
  const adds = ({ senderId, bot, ts }: SlackThreadMessage) => senderId === waited && !bot && Number(ts) > Number(messageTs)
  const lines = [`${waited ? "In" : "Earlier in"} this Slack thread (quoted context only)`]
  if ([...messages.values()].some(adds)) lines.push(`Exception: ${waited} sent the lines marked >+ after the request below. They add to it.`)
  if (partial) lines.push(`Partial history · earliest visible timestamp ${messages.keys().next().value}`)
  for (const message of messages.values()) {
    const { ts, author, senderId, text, files, shares } = message
    const name = await names.get(senderId) ?? author
    const speaker = name === senderId ? senderId : `${JSON.stringify(name)} (${senderId})`
    // Quote every untrusted value so a multiline message cannot introduce another speaker.
    const content = [text && JSON.stringify(text), files && JSON.stringify(files), shares && JSON.stringify(shares)]
      .filter(Boolean).join(" ")
    lines.push(`>${adds(message) ? "+" : ""} [${ts}] ${speaker}  ${content}`)
  }
  return lines.join("\n")
}
