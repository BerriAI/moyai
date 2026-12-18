import type { UsersConversationsResponse, WebClient } from "@slack/web-api"
import { slackMessageUrl } from "@moyai/shared"
import { WorkspaceError } from "../workspace/messages.js"
import { localRoom, memberRoom } from "./access.js"

export function slackDestinationUrl(workspaceId: string, channel: string, threadTs?: string) {
  if (threadTs) return slackMessageUrl(channel, threadTs)
  return `https://slack.com/app_redirect?${new URLSearchParams({ team: workspaceId, channel })}`
}

// Intersect the two membership lists rather than making one API call per channel.
export async function syncChannels(bot: WebClient, workspaceId: string, senderId: string) {
  async function memberships(user?: string) {
    const channels = new Map<string, string>()
    const pages: AsyncIterable<UsersConversationsResponse> = bot.paginate("users.conversations", {
      user, types: "public_channel,private_channel", exclude_archived: true, limit: 200,
    })
    for await (const page of pages) {
      for (const room of page.channels ?? []) {
        if (room.id && room.name && localRoom(room, workspaceId)) channels.set(room.id, room.name)
      }
    }
    return channels
  }
  const [mine, joined] = await Promise.all([memberships(senderId), memberships()])
  return [...mine].filter(([id]) => joined.has(id)).map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function checkSyncChannel(bot: WebClient, workspaceId: string, senderId: string, channel: string) {
  if (channel === "dm") return
  const room = await memberRoom(bot, channel, [senderId]).catch(() => null)
  if (!room || !localRoom(room, workspaceId)) {
    throw new WorkspaceError("Choose a channel in your workspace that you and Moyai both belong to.", 403)
  }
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
