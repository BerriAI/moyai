import type { UsersConversationsResponse, WebClient } from "@slack/web-api"
import { slackMessageUrl } from "@moyai/shared"
import { WorkspaceError } from "../workspace/messages.js"
import { localRoom, memberRoom } from "./access.js"
import { slackUserAuthorship, withSlackAuthorship } from "./avatar.js"
import { dmSessionTag } from "./dm-metadata.js"
import type { Destination } from "./reply.js"
import type { SlackTarget } from "./workspace.js"

// Saved with the bind when a session is synced from the web. A thread that
// started in Slack has none and shares web messages through its binding instead.
export type WebSync = Pick<Destination, "installation" | "linkId" | "target">
export const webSyncKey = (sessionId: string) => `slack:web-sync:${sessionId}`

// How a session's Slack binding names its conversation: a thread, or a whole DM.
/** Stands in for a thread in the control IDs of a DM reply that has none. */
export const unthreadedDM = "0.0"

export const slackConversationId = (channel: string, threadTs?: string) => threadTs ? `${channel}:${threadTs}` : channel

export function slackDestinationUrl(workspaceId: string, channel: string, threadTs?: string) {
  if (threadTs) return slackMessageUrl(channel, threadTs)
  return `https://slack.com/app_redirect?${new URLSearchParams({ team: workspaceId, channel })}`
}

// The Slack tools' room check on the full channel: the bot and the user are members and the channel is local.
export async function canSyncTo(bot: WebClient, workspaceId: string, senderId: string, channel: string) {
  try {
    return localRoom(await memberRoom(bot, channel, [senderId]), workspaceId)
  } catch (error) {
    if (error instanceof WorkspaceError && error.statusCode === 403) return false
    throw error
  }
}

// Check each channel the bot is in, as the Slack tools list channels. The picker and the confirm step then agree.
export async function syncChannels(bot: WebClient, workspaceId: string, senderId: string) {
  const channels: { id: string; name: string }[] = []
  const pages: AsyncIterable<UsersConversationsResponse> = bot.paginate("users.conversations", {
    types: "public_channel,private_channel", exclude_archived: true, limit: 200,
  })
  for await (const page of pages) {
    for (const { id, name } of page.channels ?? []) {
      if (id && name && await canSyncTo(bot, workspaceId, senderId, id)) channels.push({ id, name })
    }
  }
  return channels.sort((a, b) => a.name.localeCompare(b.name))
}

export async function postSessionThread(bot: WebClient, channel: string, senderId: string, title: string, link: string | undefined, sessionId: string) {
  const hint = "Reply in this thread to continue the session."
  const sent = await bot.chat.postMessage({
    // Passing the linked user's ID opens the app DM. Slack returns its actual D… channel ID.
    channel: channel === "dm" ? senderId : channel,
    ...dmSessionTag(channel, undefined, sessionId),
    text: `Moyai session ${link ?? ""}\n${hint}`,
    blocks: [
      { type: "section", text: { type: "plain_text", text: title } },
      { type: "context", elements: [{ type: "mrkdwn", text: [hint, link].filter(Boolean).join(" ") }] },
    ],
    unfurl_links: false, unfurl_media: false,
  })
  if (!sent.channel || !sent.ts || (channel === "dm" ? !sent.channel.startsWith("D") : sent.channel !== channel)) {
    throw new Error("Missing Slack thread receipt")
  }
  return { channel: sent.channel, ts: sent.ts }
}

const escapeSlack = (text: string) => text.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!)

// Slack posts files under the bot's own name, so a message with nothing else says whose they are.
export async function webFilesComment(bot: WebClient, senderId: string) {
  const author = await slackUserAuthorship(bot, senderId)
  return author ? `Files from ${escapeSlack(author.username)}` : "Files from the web chat"
}

// plain_text keeps what the owner typed as typed: Slack parses no mention, broadcast or link in it.
// Notifications and thread readers get the fallback text, where escaping &, < and > does the same.
export async function postWebMessage(bot: WebClient, { channel, threadTs, senderId }: SlackTarget, text: string, sessionId: string) {
  // A section holds 3,000 characters. Slack does not say how it counts them, so stay under it either way.
  // The u flag cuts between characters, never inside an emoji.
  const parts = text.match(/[\s\S]{1,1500}/gu) ?? []
  const escaped = escapeSlack(parts.slice(0, 2).join(""))
  const author = await slackUserAuthorship(bot, senderId)
  const sent = await withSlackAuthorship(author, identity => bot.chat.postMessage({
    channel, thread_ts: threadTs, text: escaped,
    ...dmSessionTag(channel, threadTs, sessionId),
    blocks: parts.map(part => ({ type: "section" as const, text: { type: "plain_text" as const, text: part } })),
    ...identity,
    unfurl_links: false, unfurl_media: false,
  }))
  return { channel, ts: sent.ts }
}
