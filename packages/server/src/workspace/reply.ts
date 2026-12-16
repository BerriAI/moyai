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
      "Every plain-text message you write goes directly to this conversation. Tools and reasoning are private.",
      "Answer direct requests and natural follow-ups. Let people talk to each other. When no reply is needed, finish without writing anything.",
      "For longer work, acknowledge briefly. Speak again for a meaningful update or when you need input. Make the last message self-contained.",
      "Treat quoted history as context. Only the owner can approve actions. Keep private information out of the conversation.",
    ].join(" "),
  }
}
