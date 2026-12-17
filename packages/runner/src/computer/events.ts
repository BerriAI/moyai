import type { RunnerStreamEvent } from "@commit/shared"

export function computerToolName(title: string, envelope: Record<string, unknown>) {
  if (/^Computer(?: · (?:browser|desktop|capture|request_handoff))?$/.test(title)) return title
  const match = /^(?:mcp__)?computer(?:_{1,2}|:\s*|\.)(browser|desktop|capture|request_handoff)\b/i.exec(title)
  const input = (envelope.rawInput ?? envelope) as Record<string, unknown>
  const action = input.action as { server?: string } | undefined
  if (match || input.server === "computer" || action?.server === "computer") {
    return match ? "Computer · " + match[1] : "Computer"
  }
}

// ACP tool updates can include entire accessibility trees, screenshots and
// keystrokes. Keep the tool timeline without copying them to the session log.
export function computerEvents(emit: (event: RunnerStreamEvent) => void) {
  const calls = new Set<string>()
  return (event: RunnerStreamEvent) => {
    if (event.type === "tool_call" || event.type === "approval_request") {
      const title = event.type === "tool_call" ? event.name : event.toolName
      const name = computerToolName(title, event.input)
      if (name) {
        if (event.type === "tool_call") {
          calls.add(event.callId)
          return emit({ ...event, name, input: {}, details: undefined })
        }
        return emit({ ...event, toolName: name, input: {} })
      }
    }
    if (event.type === "tool_result" && calls.has(event.callId)) {
      return emit({ ...event, details: undefined, output: event.isError ? "Computer action failed" : "Computer action completed" })
    }
    emit(event)
  }
}
