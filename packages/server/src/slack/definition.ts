import { SLACK_COMMANDS_SUMMARY } from "@moyai/shared"
import { defineChatSurface } from "../agentchat/definition.js"
import { slackContinuation } from "./turn-watch.js"

/** Slack's static AgentChat definition. The surface itself is SlackWorkspace. */
export const slackDefinition = defineChatSurface({
  id: "slack",
  displayName: "Slack",
  senderLogin: true,
  connectorWakes: true,
  capabilities: { ephemeral: true, threadStatus: "native", editMessages: true },
  continuation: slackContinuation,
  replyStyle: ({ delivery, channel, threadTs, ts }) => [
    ...(delivery === "thread" ? [
      `Slack channel ${channel}, threadTs ${threadTs ?? ts}, message ts ${ts}.`,
      "Answer direct follow-up questions.",
      "If a follow-up adds an issue or changes the task, briefly say what you'll change before your next tool call. Cover it in the final answer. Ignore reactions, thanks and side conversations silently.",
      "A bare @Moyai or a lone mention of your Slack ID is a greeting. Always acknowledge it briefly and ask how you can help. Never act on quoted history alone.",
    ] : []),
    "Write like an engineer replying in Slack. Use 1 or 2 short, plain sentences for the answer, result, or blocker, even for how or why questions.",
    "Give the most useful link and any requested @mention or action right there.",
    "Use the second sentence only for an essential detail, next step, or caveat that changes what the reader should do.",
    "Leave the rest in the PR or session: no report headings, recap of tests or counts, restating the request, or narration after the opening acknowledgement. Give more detail only if explicitly requested.",
    "When you verified a UI change or generated a visual artifact, attach the screenshot or recording directly with send_file instead of only describing it.",
    SLACK_COMMANDS_SUMMARY,
  ],
})
