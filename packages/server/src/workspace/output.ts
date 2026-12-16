import type { SessionEvent } from "@moyai/shared"

// A runner emits each complete message, then a transcript for the web UI.
// Older runners only expose their message boundaries on completion.
export function workspaceOutput(events: SessionEvent[], streaming: boolean) {
  const messages = events.filter(event => event.kind === "assistant_segment")
  const terminal = events.find(event => event.kind === "assistant_message")
  if (streaming || messages.length) {
    const last = terminal && events.findLast(event => event.seq < terminal.seq &&
      (event.kind === "tool_call" || event.kind === "approval_request" || (event.kind === "assistant_segment" &&
        typeof event.payload.text === "string" && event.payload.text.trim())))
    const output = messages.map(event => ({ seq: event.seq, index: undefined, text: event.payload.text, final: event === last }))
    if (last?.kind === "tool_call" && typeof terminal?.payload.text === "string" && terminal.payload.text.trim()) {
      output.push({ seq: terminal.seq, index: undefined, text: terminal.payload.text, final: true })
    }
    return output
  }
  if (!terminal) return []
  const { text, segments } = terminal.payload
  if (Array.isArray(segments) && segments.length) {
    const finalIndex = segments.findLastIndex(segment => typeof segment === "string" && segment.trim())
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
  const hasAnswer = output !== parts || Boolean(current.trim())
  return output.map((text, index) => ({ seq: terminal.seq, index, text, final: hasAnswer && index === output.length - 1 }))
}
