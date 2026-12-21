import type { AgentChatCard, AgentChatReply } from "../agentchat/types.js"

export const adaptiveCardType = "application/vnd.microsoft.card.adaptive"

export interface TeamsAttachment {
  contentType: string
  content: Record<string, unknown>
}

function card(body: unknown[], actions: unknown[] = []): TeamsAttachment {
  return {
    contentType: adaptiveCardType,
    content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      type: "AdaptiveCard",
      version: "1.4",
      body,
      ...(actions.length && { actions }),
    },
  }
}

const text = (value: string) => ({ type: "TextBlock", text: value, wrap: true })

/** Renders a neutral AgentChat card as a Teams Adaptive Card. */
export function renderTeamsCard(value: AgentChatCard): TeamsAttachment {
  switch (value.kind) {
    case "signIn":
      return card([text(value.text)], [{ type: "Action.OpenUrl", title: value.label, url: value.url }])
    case "picker":
      return card([
        text(value.title),
        {
          type: "Input.ChoiceSet", id: "choice", value: value.selected,
          choices: value.options.map(option => ({ title: option.label, value: option.id })),
        },
      ], [{ type: "Action.Submit", title: "Save", data: { action: value.action } }])
    case "notice":
      return card([text(value.text)])
    case "link":
      return card([text(value.text)], [{ type: "Action.OpenUrl", title: value.label, url: value.url }])
  }
}

/** A Bot Framework message activity for a reply. Slack-native blocks are ignored. */
export function teamsActivity(reply: AgentChatReply) {
  // A card carries its own text; the plain text becomes the notification summary.
  if (reply.card) return { type: "message", summary: reply.text, attachments: [renderTeamsCard(reply.card)] }
  return { type: "message", text: reply.text, textFormat: "markdown" }
}
