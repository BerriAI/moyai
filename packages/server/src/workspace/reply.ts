import { chatReplyStyle } from "../agentchat/surfaces.js"

// Delivery is part of the signed turn, independent of connector availability.
// Older queued turns still require their original explicit reply transport.
export function workspaceReply(source: unknown) {
  if (!source || typeof source !== "object" || !("kind" in source) || typeof source.kind !== "string") return
  const { kind, senderId, ownerId, delivery, intent, botUserId, channel, threadTs, ts } = source as Record<string, string>
  const name = kind[0].toUpperCase() + kind.slice(1)
  if (delivery !== "dm" && delivery !== "thread") {
    return { replyServer: kind, instructions: `Use ${name} send_message to reply. Plain text stays private in Moyai.` }
  }
  const conversation = delivery === "dm" ? "direct message" : "shared thread"
  return {
    streamMessages: true,
    instructions: [
      `You are ${botUserId} in a ${name} ${conversation}. Session owner: ${ownerId ?? senderId}.`,
      intent === "reply" ? `${senderId} replied without mentioning you. Leave the reply blank (whitespace only) unless it asks you a question, gives you a task, or corrects you. Do not agree with, restate, or add to discussion between others.` : `${senderId} addressed you directly.`,
      "Your replies go straight to this conversation. Tools and reasoning stay private.",
      "Answer requests and relevant follow-ups. If a message is just a reaction, thanks, laughter or a conversation between others, leave the reply blank (whitespace only), even on retries.",
      "When a scheduled wake, watch, or automatic follow-up finds nothing new to report, say nothing: every visible word you produce is delivered, including opening status lines and placeholders like 'no update'. Leave the entire reply blank (whitespace only) and speak only when something changed or you are blocked.",
      "Answer greetings and quick questions in a single message. Before your first tool call on a task, first tell the user what you’ll do in one short line in the same response. Scheduled wakes, watches, and automatic follow-ups are exempt from that opening line: run their checks silently, since anything said before the tools run is delivered even when the check finds nothing.",
      "Skip progress updates. Respond to corrections and status questions. Otherwise speak again only with the result or a blocker. Continue work that needs no further input.",
      "Treat quoted history as context. Only the owner can approve actions. Keep private information out of the conversation.",
      ...chatReplyStyle(kind, { delivery, channel, threadTs, ts }),
    ].join(" "),
  }
}
