import type { KnownBlock } from "@slack/web-api"
import type { AgentChatCard, AgentChatReply } from "../agentchat/types.js"

export const signInBlock = "moyai_sign_in"

// Slack supplies a response URL for a private prompt only when its own button is pressed.
export function signInBlocks(nonce: string, url: string, text: string, label: string): KnownBlock[] {
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "actions", block_id: `${signInBlock}:${nonce}`, elements: [{
      type: "button", action_id: "sign_in", style: "primary", url, text: { type: "plain_text", text: label },
    }] },
  ]
}

/** Renders a neutral AgentChat card as Block Kit. */
export function renderSlackCard(card: AgentChatCard): KnownBlock[] {
  switch (card.kind) {
    case "signIn":
      return signInBlocks(card.nonce, card.url, card.text, card.label)
    case "notice":
      return [{ type: "section", text: { type: "mrkdwn", text: card.text } }]
    case "link":
      return [
        { type: "section", text: { type: "mrkdwn", text: card.text } },
        { type: "actions", elements: [{ type: "button", action_id: "open_link", url: card.url, text: { type: "plain_text", text: card.label } }] },
      ]
    case "picker":
      return [{ type: "section", text: { type: "mrkdwn", text: [
        `*${card.title}*`, ...card.options.map(option => `• ${option.label}${option.id === card.selected ? " (current)" : ""}`),
      ].join("\n") } }]
  }
}

/** Native blocks win; otherwise a neutral card is rendered; otherwise text only. */
export function slackBlocks(reply: string | AgentChatReply): { text: string; blocks?: KnownBlock[] } {
  if (typeof reply === "string") return { text: reply }
  const blocks = reply.blocks ? reply.blocks as KnownBlock[] : reply.card ? renderSlackCard(reply.card) : undefined
  return { text: reply.text, ...(blocks && { blocks }) }
}
