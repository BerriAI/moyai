import { WebAPIPlatformError, type UsersConversationsResponse, type WebClient } from "@slack/web-api"
import { canSyncToSlack, slackMessageUrl, type Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { WorkspaceError, type SecretBox } from "../workspace/messages.js"
import { localRoom, memberRoom } from "./access.js"
import { deliverOnce, DeliveryError } from "./delivery.js"
import type { Destination } from "./reply.js"
import type { SlackWorkspace } from "./workspace.js"

// A conversation can also originate in Slack. Only an explicit web sync
// grants permission to post new messages from this particular session.
type WebSync = Pick<Destination, "installation" | "linkId" | "target">

export const webSyncKey = (sessionId: string) => `slack:web-sync:${sessionId}`

export async function webSync(store: Store, box: SecretBox, sessionId: string) {
  const key = webSyncKey(sessionId)
  return box.open<WebSync>(key, await store.getGatewayGrant(key))
}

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
  const room = await memberRoom(bot, channel, [senderId]).catch(error => {
    if (!(error instanceof WebAPIPlatformError || error instanceof WorkspaceError)) throw error
    return null
  })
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

export async function mirrorWebMessage(
  store: Store, box: SecretBox, workspace: SlackWorkspace, session: Session, runId: string, seq: number,
  sync: WebSync, renew: () => Promise<void>,
) {
  const [event] = await store.listEvents(session.id, seq - 1, 1, seq)
  if (event?.kind !== "user_message" || event.runId !== runId || event.payload.userId !== session.userId ||
      event.payload.source || event.payload.automatic || event.payload.background || typeof event.payload.text !== "string") return
  const { installation, target, linkId } = sync
  const { channel, threadTs, senderId } = target
  if (!threadTs) return
  const direct = channel.startsWith("D")
  const bot = await workspace.botClient(installation)
  const author = direct ? "You" : "Session owner"
  // Reserve room for attribution under Slack's recommended 4,000 characters.
  // The Unicode flag keeps surrogate pairs together at a part boundary.
  const parts = event.payload.text.match(/[\s\S]{1,3900}/gu) ?? []
  for (const [index, part] of parts.entries()) {
    const text = `${author} · Moyai web\n${part}`
    const key = `slack:turn:${runId}:web:${seq}:${index}`
    const sent = await deliverOnce(store, box, key, { target, text }, async () => {
      // Keep pasted Slack syntax literal, including <!channel> and user mentions.
      const result = await bot.chat.postMessage({
        channel, thread_ts: threadTs, text, mrkdwn: false, parse: "none",
        unfurl_links: false, unfurl_media: false,
      })
      if (!result.ts || result.channel !== channel) throw new DeliveryError("Missing Slack message receipt.")
      return { channel, ts: result.ts }
    }, async () => {
      const settings = await workspace.current()
      if (!settings?.workspaceId || settings.installation !== installation) throw new WorkspaceError("Slack disconnected.", 403)
      if (!direct) await checkSyncChannel(bot, settings.workspaceId, senderId, channel)
      const current = await store.getSession(session.id)
      if (!current || !canSyncToSlack(current) || current.userId !== session.userId || current.teamId !== session.teamId ||
        (await workspace.messages.linkedSender(installation, current, senderId))?.linkId !== linkId ||
        !await workspace.messages.ownsConversation(installation, senderId, `${channel}:${threadTs}`, current) ||
        await workspace.steering.asleep(installation, channel, threadTs) ||
        (await workspace.current())?.installation !== installation) {
        throw new WorkspaceError("Slack sync is no longer available.", 403)
      }
      await renew()
    })
    await store.appendEvent(session.id, runId, "conversation_changed", { ts: sent.ts, mirrored: true })
  }
}
