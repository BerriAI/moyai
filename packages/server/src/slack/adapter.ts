import type { KnownBlock } from "@slack/web-api"
import type { AgentChatAdapter } from "../agentchat/adapter.js"
import type { AgentChatCard, AgentChatReceipt, AgentChatReply, ConversationRef } from "../agentchat/types.js"
import { WorkspaceError } from "../workspace/messages.js"
import { renderSlackCard, slackBlocks } from "./cards.js"
import { slackClient } from "./client.js"
import { slackDeliveryPolicy } from "./delivery.js"

type Post = (botToken: string, target: { channel: string; threadTs?: string; senderId: string }, text: string,
  link?: string, blocks?: KnownBlock[]) => Promise<string | void>

/**
 * Slack's AgentChat adapter. Wraps the Slack Web API calls that SlackWorkspace
 * already used, so the shared layer can post, update and render cards without
 * knowing about Block Kit or bot tokens.
 */
export class SlackAdapter implements AgentChatAdapter {
  readonly id = "slack" as const
  readonly displayName = "Slack"
  readonly capabilities = { ephemeral: true, threadStatus: "native", editMessages: true } as const
  readonly delivery = slackDeliveryPolicy
  private token?: (installation: string) => Promise<string | null>

  constructor(private readonly post: Post, private readonly client = slackClient) {}

  /** Bound after the owning workspace exists, since tokens live in its installation settings. */
  connect(token: (installation: string) => Promise<string | null>) {
    this.token = token
  }

  private async botToken(installation: string) {
    const token = await this.token?.(installation)
    if (!token) throw new WorkspaceError("Slack is disconnected.", 409)
    return token
  }

  async send(ref: ConversationRef, reply: AgentChatReply): Promise<AgentChatReceipt> {
    const { text, blocks } = slackBlocks(reply)
    const ts = await this.post(await this.botToken(ref.installation),
      { channel: ref.conversation, threadTs: ref.thread, senderId: "" }, text, undefined, blocks)
    return { ref, ...(ts && { messageId: ts }) }
  }

  async update(receipt: AgentChatReceipt, reply: AgentChatReply) {
    if (!receipt.messageId) throw new WorkspaceError("Slack did not confirm the message update.")
    const bot = this.client(await this.botToken(receipt.ref.installation))
    const { text, blocks } = slackBlocks(reply)
    const updated = await bot.chat.update({
      channel: receipt.ref.conversation, ts: receipt.messageId, text,
      // chat.update keeps existing blocks unless they are replaced; always send a replacement.
      blocks: blocks ?? [],
    })
    if (!updated.ok) throw new WorkspaceError("Slack did not confirm the message update.")
  }

  mention(sender: { id: string }) {
    return `<@${sender.id}>`
  }

  renderCard(card: AgentChatCard) {
    return renderSlackCard(card)
  }
}
