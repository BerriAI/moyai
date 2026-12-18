import type { UsersConversationsResponse, WebClient } from "@slack/web-api"
import { slackMessageUrl } from "@moyai/shared"
import { WorkspaceError } from "../workspace/messages.js"
import { localRoom, memberRoom } from "./access.js"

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

export async function postSessionThread(bot: WebClient, channel: string, senderId: string, title: string, link?: string) {
  const hint = "Reply in this thread to continue the session."
  const sent = await bot.chat.postMessage({
    // Passing the linked user's ID opens the app DM. Slack returns its actual D… channel ID.
    channel: channel === "dm" ? senderId : channel,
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
