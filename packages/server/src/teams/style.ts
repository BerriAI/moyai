import type { ReplyContext } from "../agentchat/style.js"

/** Teams-only reply rules, appended after the shared chat instructions. */
export function teamsReplyStyle(context: ReplyContext): string[] {
  return [
    "Write like an engineer replying in Microsoft Teams. Use 1 or 2 short, plain sentences for the answer, result, or blocker, and put the most useful link right there.",
    "Teams renders standard Markdown. Do not use Slack syntax such as <@U123>, <url|label> or `!` commands.",
    context.delivery === "thread"
      ? "Everyone in this channel or chat can read your replies. Only the session owner can approve actions."
      : "This is a private chat with the session owner.",
  ]
}
