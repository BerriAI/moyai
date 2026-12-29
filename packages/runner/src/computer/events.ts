import type { RunnerStreamEvent } from "@moyai/shared"

/** Open Computer Use's tools, and Playwright's for the person's Chrome, for sessions on a person's own computer. */
const appTools = "browser_[a-z_]+|list_apps|list_windows|get_app_state|query|click|perform_secondary_action|scroll|drag|type_text|press_key|set_value|select_text"
const tools = `${appTools}|browser|desktop|capture|request_handoff`
const usesApps = new RegExp(`^Computer · (?:${appTools})$`)
const named = new RegExp(`^Computer(?: · (?:${tools}))?$`)
const called = new RegExp(`^(?:mcp__)?computer(?:_{1,2}|:\\s*|\\.|/)(${tools})\\b`, "i")

export function computerToolName(title: string, envelope: Record<string, unknown>) {
  if (named.test(title)) return title
  const match = called.exec(title)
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
        // On their own computer a person has to see which app and what text they are allowing.
        return emit({ ...event, toolName: name, input: usesApps.test(name) ? event.input : {} })
      }
    }
    if (event.type === "tool_result" && calls.has(event.callId)) {
      return emit({ ...event, details: undefined, output: event.isError ? "Computer action failed" : "Computer action completed" })
    }
    emit(event)
  }
}
