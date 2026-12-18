import type { App } from "@microsoft/teams.apps"
import type { WorkspaceThreadMessage } from "@moyai/shared"
import { parseFragment, type DefaultTreeAdapterMap } from "parse5"

function plainText(node: DefaultTreeAdapterMap["node"]): string {
  if ("value" in node) return node.value
  if (!("childNodes" in node)) return ""
  const text = node.childNodes.map(plainText).join("")
  return ["br", "p", "div", "li"].includes(node.nodeName) ? text + "\n" : text
}

// Both the initial prompt and the web transcript use only the signed Teams thread.
export async function channelHistory(app: App, team: string, channel: string, root: string): Promise<WorkspaceThreadMessage[]> {
  const { teams } = await import("@microsoft/teams.graph-endpoints")
  const messages = teams.channels.messages
  const path = { "team-id": team, "channel-id": channel, "chatMessage-id": root }
  const options = { requestConfig: { timeout: 6000 } }
  const [parent, replies] = await Promise.all([
    app.graph.call(messages.get, path, options), app.graph.call(messages.replies.list, { ...path, $top: 50 }, options),
  ])
  return [parent, ...(replies.value ?? [])].flatMap(message => {
    const { id, body, from } = message
    if (!id || !/^\d+$/.test(id) || !body?.content || message.deletedDateTime || message.messageType !== "message") return []
    const text = (body.contentType === "html" ? plainText(parseFragment(body.content)) : body.content).trim()
    if (!text || /^(?:!aside\b|\(aside\))/i.test(text)) return []
    const account = from?.user ?? from?.application
    return [{ ts: id, text, senderId: account?.id ?? "", author: account?.displayName ?? "Unknown",
      bot: !!from?.application, edited: !!message.lastEditedDateTime }]
  }).sort((a, b) => Number(a.ts) - Number(b.ts))
}
