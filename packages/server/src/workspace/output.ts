import type { SessionEvent } from "@moyai/shared"

// A runner emits each complete message, then a transcript for the web UI.
// Older runners only expose their message boundaries on completion.
export function workspaceOutput(events: SessionEvent[], streaming: boolean) {
  const messages = events.filter(event => event.kind === "assistant_segment")
  if (streaming || messages.length) return messages.map(({ seq, payload }) => ({ seq, index: undefined, text: payload.text }))
  const terminal = events.find(event => event.kind === "assistant_message")
  if (!terminal) return []
  const { text, segments } = terminal.payload
  if (Array.isArray(segments)) return segments.map((text, index) => ({ seq: terminal.seq, index, text }))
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
  return output.map((text, index) => ({ seq: terminal.seq, index, text }))
}
