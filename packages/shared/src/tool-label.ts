import { ToolActivityDetailsSchema, type ToolActivityDetails } from "./protocol.js"

// ACP titles may contain commands or arguments. Only display short tool identifiers.
export function toolLabel(title: unknown, details?: ToolActivityDetails): string {
  if (details?.command || (details?.kind === "execute" && !details.path)) return "Run command"
  const fallback = details?.kind === "edit" ? "Edit file" : "Tool"
  if (typeof title !== "string") return fallback
  const name = title.replace(/^mcp__(?:slack|slack_files)__(?=[a-z_]+$)/i, "Slack ").replace(/^(?:mcp__)?(?:litellm|skills|images|moyai)(?::\s*|__|\.|\s+)/i, "")
  if (/^Computer · (browser|desktop|capture|request_handoff)$/.test(name)) return name.replace("_", " ")
  if (/^(run|exec|bash|shell|terminal)(?=$|[\s_:(-])/i.test(name)) return "Run command"
  if (/^[a-z][a-z0-9]*(?:[_ -]{1,2}[a-z][a-z0-9]*){0,6}$/i.test(name) && !name.includes(" -") && name.length <= 52 && !/[a-z0-9]{20}/i.test(name)) {
    const label = name.replace(/[_-]+/g, " ")
    return label.charAt(0).toUpperCase() + label.slice(1)
  }
  if (/^(read|opened|cat|head|tail)\b/i.test(name)) return "Read file"
  if (/^(list|ls)\b/i.test(name)) return "List files"
  if (/^(edit|write|patch|apply_patch)\b/i.test(name)) return "Edit file"
  if (/^(search|find|grep|rg)\b/i.test(name)) return "Search"
  return fallback
}

/**
 * The one line a session's sidebar row shows while it works, from a tool_call event's payload.
 * It is the same short label the transcript shows, so it never carries a command, a path or an argument.
 * A tool_call that reports output is progress from a tool that was already named, possibly long after
 * a newer one started, so it names nothing.
 */
export function toolActivity(payload: { name?: unknown; details?: unknown }): string | undefined {
  const parsed = ToolActivityDetailsSchema.safeParse(payload.details)
  const details = parsed.success ? parsed.data : undefined
  if (details?.output !== undefined || details?.stderr !== undefined || details?.exitCode !== undefined) return
  return toolLabel(payload.name, details)
}
