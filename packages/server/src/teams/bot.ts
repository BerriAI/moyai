import { AdaptiveCard, ChoiceSetInput, SubmitAction } from "@microsoft/teams.cards"
import { App, type IFilesAccessor } from "@microsoft/teams.apps"
import { stripMentionsText, type Activity } from "@microsoft/teams.api"
import { ConsoleLogger } from "@microsoft/teams.common"
import { parseCommand, type SessionCommands } from "../workspace/commands.js"
import type { SecretBox, SenderProfile } from "../workspace/messages.js"
import type { WorkspaceRequest } from "../workspace/inbox.js"

export interface TeamsSettings {
  clientId: string
  clientSecret: string
  tenantId: string
  installation: string
  revision: string
}

export function teamsApp({ clientId, tenantId, clientSecret }: TeamsSettings, receive?: (activity: Activity, files: IFilesAccessor) => Promise<void>) {
  // Fastify forwards the request to App.server. Keep SDK diagnostics (including raw activities) private.
  const app = new App({
    clientId, tenantId, clientSecret, dangerouslyAllowUnauthenticatedRequests: false,
    logger: new ConsoleLogger("teams", { pattern: "-*" }),
  })
  if (receive) app.use(async ({ activity, files }) => receive(activity, files))
  return app
}

export function teamsRequest(settings: TeamsSettings, activity: Activity, box: SecretBox, hasFiles = false): WorkspaceRequest | undefined {
  const { conversation, from, recipient, channelData, channelId, id } = activity
  if (channelId !== "msteams" || recipient?.id !== `28:${settings.clientId}` || !conversation?.id
    || (channelData?.tenant?.id ?? conversation.tenantId) !== settings.tenantId
    || (conversation.tenantId && conversation.tenantId !== settings.tenantId)
    || !id || (activity.type !== "message" && activity.type !== "messageDelete" && activity.type !== "messageUpdate")) return
  if (activity.type === "message" && (!from?.id || !from.aadObjectId || from.role === "bot" || from.id === recipient.id)) return
  const direct = conversation.conversationType === "personal"
  if (!direct && conversation.conversationType !== "channel" && conversation.conversationType !== "groupChat") return
  // Teams channel conversation IDs include the root message ID, even on the first mention.
  const [channel, root] = conversation.id.split(";messageid=")
  const threadTs = direct ? undefined : channelData?.replyChain?.id || root || activity.replyToId || id
  const base = { installation: settings.installation, channel, ts: id, threadTs, userId: from?.id, direct, serviceUrl: activity.serviceUrl?.replace(/\/+$/, "") }
  const message = { id: `${channel}:${id}`, text: "", metadata: { ts: id, displayName: from?.name, aadObjectId: from?.aadObjectId, team: channelData?.team?.aadGroupId } }
  if (activity.type === "messageDelete" || activity.type === "messageUpdate") {
    return { ...base, message, isMention: false, isChannelReply: false }
  }
  if (activity.value) {
    const { picker, choice } = activity.value
    if (direct || typeof picker !== "string" || typeof choice !== "string" || !/^[^\s<>`]{1,150}$/.test(choice)) return
    const selection = box.open<Selection>(pickerPurpose(base), picker)
    const chain = channelData?.replyChain?.id || root
    if (!selection || selection.expiresAt <= Date.now() || (chain && chain !== selection.threadTs)) return
    const text = `/${selection.action} ${choice}`
    const command = parseCommand(text, false)
    if (!command || command.action !== selection.action || (command.action === "profile" && command.op !== "apply")) return
    return { ...base, isMention: false, isChannelReply: true, threadTs: selection.threadTs, command, selection,
      message: { ...message, text } }
  }
  const mentions = activity.entities?.filter(entity => entity.type === "mention") ?? []
  const isMention = mentions.some(entity => entity.mentioned.id === recipient.id)
  const isChannelReply = !direct && !isMention
  if (isChannelReply && threadTs === id) return
  const text = stripMentionsText(activity, { accountId: recipient.id })?.trim() || (hasFiles ? "See attached files." : isMention ? "@Moyai" : "")
  if (!text || (isChannelReply && /^(!aside\b|\(aside\))/i.test(text))) return
  const teammate = mentions.find(entity => entity.mentioned.id !== recipient.id && entity.text
    && text.replace(/^\S+\s+/, "") === entity.text)
  const command = direct ? undefined : parseCommand(text, isMention, teammate?.mentioned.id)
  return { ...base, isMention, isChannelReply, command, message: { ...message, text } }
}

interface Selection {
  action: "model" | "agent" | "profile"
  threadTs: string
  linkId: string
  sessionId: string
  expiresAt: number
}

function pickerPurpose({ installation, channel, userId }: Pick<WorkspaceRequest, "installation" | "channel" | "userId">) {
  return `teams:picker:${installation}:${channel}:${userId}`
}

export async function pickerCard(box: SecretBox, commands: SessionCommands, request: WorkspaceRequest,
  sender: SenderProfile, sessionId: string) {
  const { command, threadTs } = request
  const action = command?.action
  if (!threadTs || (action !== "model" && action !== "agent" && action !== "profile")) return
  const options = await commands.suggestions(request.installation, sender, action, "")
  const items = options.options ?? options.option_groups?.flatMap(group => group.options) ?? []
  if (!items.length) return
  const picker = box.seal(pickerPurpose(request), {
    action, threadTs, linkId: sender.linkId, sessionId, expiresAt: Date.now() + 15 * 60_000,
  } satisfies Selection)
  const choices = items.map(item => ({ title: action === "model" ? item.value : item.text.text, value: item.value }))
  const input = new ChoiceSetInput(...choices).withId("choice").withLabel(`Choose a ${action}`).withStyle("filtered").withIsRequired()
  return new AdaptiveCard(input).withActions(new SubmitAction().withTitle("Save").withData({ picker }))
}
