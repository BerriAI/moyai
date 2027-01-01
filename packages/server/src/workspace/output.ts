import { hasVisibleText, type SessionEvent } from "@moyai/shared"

// A runner emits each complete message, then a transcript for the web UI.
// Older runners only expose their message boundaries on completion.
export function workspaceOutput(events: SessionEvent[], streaming: boolean) {
  const messages = events.filter(event => event.kind === "assistant_segment")
  const terminal = events.find(event => event.kind === "assistant_message")
  // The turn ended on an intentionally blank (invisible-only) reply. The
  // runner drops that segment, and an older runner with personal secrets stores
  // no deltas either, so without the mark the previous visible segment — a
  // private progress update — would read as the final answer.
  const blankFinal = terminal?.payload.blankFinal === true
  if (streaming || messages.length) {
    const last = terminal && events.findLast(event => event.seq < terminal.seq &&
      (event.kind === "tool_call" || event.kind === "approval_request" ||
        event.kind === "assistant_delta" || event.kind === "assistant_segment"))
    // Some adapters run cleanup after the answer. Accept the last segment
    // only if completion singles it out and no new (even blank) reply began.
    // Never post the joined transcript or synthesize another message.
    const segments = terminal?.payload.segments
    const closing = blankFinal ? undefined
      : last?.kind === "tool_call" && Array.isArray(segments) && segments.length > 1 &&
        terminal?.payload.text === segments.at(-1) && messages.at(-1)?.payload.text === terminal?.payload.text
        ? messages.at(-1) : last
    return messages.map(event => ({ seq: event.seq, index: undefined, text: event.payload.text, final: event === closing }))
  }
  if (!terminal) return []
  const { text, segments } = terminal.payload
  if (Array.isArray(segments) && segments.length) {
    const finalIndex = blankFinal ? -1 : segments.findLastIndex(segment => typeof segment === "string" && segment.trim())
    return segments.map((text, index) => ({ seq: terminal.seq, index, text, final: index === finalIndex }))
  }
  // Before segments, tools separated streams of text. Only split when
  // the redacted completion confirms the exact contents of the stream.
  const parts: string[] = []
  let current = ""
  const calls = new Set<unknown>()
  for (const { kind, payload } of events) {
    if (kind === "assistant_delta" && typeof payload.text === "string") current += payload.text
    if (kind === "tool_call" && !calls.has(payload.callId)) {
      calls.add(payload.callId)
      if (current) parts.push(current)
      current = ""
    }
  }
  if (current) parts.push(current)
  const output = parts.join("") === text || parts.join("\n\n") === text ? parts : [text]
  const hasAnswer = !blankFinal && (output !== parts || Boolean(current.trim()))
  return output.map((text, index) => ({ seq: terminal.seq, index, text, final: hasAnswer && index === output.length - 1 }))
}

/** Marks which segments answer a direction the owner steered into the running turn. */
export function repliesToDirections(events: SessionEvent[], direction = 0) {
  const replies = new Map<number, "pending" | "answered">
  let started: number | undefined
  for (const event of events) {
    if (event.kind === "user_message" && event.payload.steered) direction = event.seq
    // The runner omits empty segments, so whitespace alone cannot start a reply.
    if (event.kind === "assistant_delta" && typeof event.payload.text === "string" && hasVisibleText(event.payload.text)) started ??= event.seq
    if (event.kind !== "assistant_segment") continue
    if (direction) {
      const answered = (started ?? event.seq) > direction
      replies.set(event.seq, answered ? "answered" : "pending")
      if (answered) direction = 0
    }
    started = undefined
  }
  return replies
}
