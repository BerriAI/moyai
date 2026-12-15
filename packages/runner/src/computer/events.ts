import type { RunnerStreamEvent } from "@moyai/shared"

// ACP tool updates can include entire accessibility trees, screenshots and
// keystrokes. Keep the tool timeline without copying them to the session log.
export function computerEvents(emit: (event: RunnerStreamEvent) => void) {
  const calls = new Set<string>()
  return (event: RunnerStreamEvent) => {
    if (event.type === "tool_call" || event.type === "approval_request") {
      const title = event.type === "tool_call" ? event.name : event.toolName
      const match = /^(?:mcp__)?computer(?:_{1,2}|:\s*|\.)(browser|desktop|capture|request_handoff)\b/i.exec(title)
      const input = (event.input.rawInput ?? event.input) as Record<string, unknown>
      const action = input.action as { server?: string } | undefined
      if (match || input.server === "computer" || action?.server === "computer") {
        const name = match ? "Computer · " + match[1] : "Computer"
        if (event.type === "tool_call") {
          calls.add(event.callId)
          return emit({ ...event, name, input: {} })
        }
        return emit({ ...event, toolName: name, input: {} })
      }
    }
    if (event.type === "tool_result" && calls.has(event.callId)) {
      return emit({ ...event, output: event.isError ? "Computer action failed" : "Computer action completed" })
    }
    emit(event)
  }
}
