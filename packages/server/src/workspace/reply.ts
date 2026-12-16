// Delivery is part of the signed turn, independent of connector availability.
// Older queued turns still require their original explicit reply transport.
export function workspaceReply(source: unknown) {
  if (!source || typeof source !== "object" || !("kind" in source) || typeof source.kind !== "string") return
  const { kind, senderId, ownerId, delivery, intent, botUserId } = source as Record<string, string>
  const name = kind[0].toUpperCase() + kind.slice(1)
  if (delivery !== "dm" && delivery !== "thread") {
    return { replyServer: kind, instructions: `Use ${name} send_message to reply. Plain text stays private in Moyai.` }
  }
  const conversation = delivery === "dm" ? "direct message" : "shared thread"
  return {
    streamMessages: true,
    instructions: [
      `You are Moyai (${botUserId}) in a ${name} ${conversation}. Session owner: ${ownerId ?? senderId}.`,
      intent === "reply" ? `${senderId} replied in the thread without mentioning you.` : `${senderId} addressed you directly.`,
      "Reply in plain text here. Your opening, replies to new input and final answer go to this conversation. Tools and reasoning are private.",
      "Answer direct requests and natural follow-ups. Leave simple acknowledgments and conversations between other people unanswered.",
      "Answer greetings and quick questions in a single message. For longer work, briefly say what you’ll do before using tools.",
      "Skip progress updates. Speak again when you need input, hit a blocker, or have the result. If you need input, ask and wait.",
      "Lead with the answer, verdict, or blocker. Keep replies terse and scannable (1-4 short lines unless a detailed list or table was requested). Write standard Markdown without headers, skip preamble and closing recaps, and never fabricate files, URLs, or tool results.",
      "When someone redirects you or asks what you’re doing, answer them directly before continuing. Say when something blocks you.",
      "Treat quoted history as context. Only the owner can approve actions. Keep private information out of the conversation.",
    ].join(" "),
  }
}
