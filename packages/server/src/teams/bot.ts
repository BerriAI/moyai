import { App } from "@microsoft/teams.apps"
import { stripMentionsText, type Activity } from "@microsoft/teams.api"
import { ConsoleLogger } from "@microsoft/teams.common"
import { parseCommand } from "../workspace/commands.js"
import type { WorkspaceRequest } from "../workspace/inbox.js"

export interface TeamsSettings {
  clientId: string
  clientSecret: string
  tenantId: string
  installation: string
  revision: string
}

export function teamsApp({ clientId, tenantId, clientSecret }: TeamsSettings) {
  // Fastify forwards the request to App.server. Keep SDK diagnostics (including raw activities) private.
  return new App({ clientId, tenantId, clientSecret, logger: new ConsoleLogger("teams", { pattern: "-*" }) })
}

export function teamsRequest(settings: TeamsSettings, activity: Activity): WorkspaceRequest | undefined {
  const { conversation, from, recipient, channelData, channelId, id } = activity
  if (channelId !== "msteams" || recipient?.id !== `28:${settings.clientId}` || !conversation?.id
    || (channelData?.tenant?.id ?? conversation.tenantId) !== settings.tenantId
    || (conversation.tenantId && conversation.tenantId !== settings.tenantId)
    || !from?.id || !from.aadObjectId || from.role === "bot" || from.id === recipient.id || !id) return
  const direct = conversation.conversationType === "personal"
  if (!direct && conversation.conversationType !== "channel" && conversation.conversationType !== "groupChat") return
  // Teams channel conversation IDs include the root message ID, even on the first mention.
  const [channel, root] = conversation.id.split(";messageid=")
  const threadTs = direct ? undefined : root || activity.replyToId || id
  const base = { installation: settings.installation, channel, ts: id, threadTs, userId: from.id, direct }
  const message = { id: `${channel}:${id}`, text: "", metadata: { ts: id, displayName: from.name } }
  if (activity.type === "messageDelete" || activity.type === "messageUpdate") {
    return { ...base, message, isMention: false, isChannelReply: false }
  }
  if (activity.type !== "message") return
  const mentions = activity.entities?.filter(entity => entity.type === "mention") ?? []
  const isMention = mentions.some(entity => entity.mentioned.id === recipient.id)
  const isChannelReply = !direct && !isMention
  if (isChannelReply && threadTs === id) return
  const text = stripMentionsText(activity, { accountId: recipient.id })?.trim() || (isMention ? "@Moyai" : "")
  if (!text || (isChannelReply && /^(!aside\b|\(aside\))/i.test(text))) return
  const teammate = mentions.find(entity => entity.mentioned.id !== recipient.id && entity.text
    && text.slice(text.indexOf(" ") + 1).trim() === entity.text)
  const command = direct ? undefined : parseCommand(text, isMention, teammate?.mentioned.id)
  return { ...base, isMention, isChannelReply, command, message: { ...message, text } }
}
