const classesByTool = {
  "moyai: github_pr_checks": [
    "github.checks_repo_outside_grant", "github.checks_access_denied", "github.checks_not_found",
    "github.checks_rate_limited", "github.checks_request_rejected", "github.checks_unavailable",
  ],
  "slack_files: send_file": [
    "slack.file_invalid_metadata", "slack.file_unreadable", "slack.file_access_denied", "slack.file_destination_not_found",
    "slack.file_missing_scope", "slack.file_rate_limited", "slack.file_delivery_unconfirmed",
    "slack.file_transfer_timeout", "slack.file_transfer_failed", "slack.file_permission_check_failed",
  ],
} as const

type Tool = keyof typeof classesByTool
export type McpToolErrorClass<T extends Tool> = (typeof classesByTool)[T][number]

const prefix = "Moyai tool error: "
const allowedClasses = new Map<string, ReadonlySet<string>>()
for (const tool of Object.keys(classesByTool) as Tool[]) {
  const allowed = new Set<string>(classesByTool[tool])
  allowedClasses.set(tool, allowed)
  allowedClasses.set("mcp__" + tool.replace(": ", "__"), allowed)
}

export function classifiedMcpFailure<T extends Tool>(_tool: T, errorClass: McpToolErrorClass<NoInfer<T>>, message: string) {
  return { isError: true, content: [{ type: "text" as const, text: prefix + errorClass + "\n" + message }] }
}

export function readMcpToolErrorClass(tool: string, text: unknown) {
  const allowed = allowedClasses.get(tool)
  if (!allowed || typeof text !== "string") return
  const start = text.startsWith("\x60\x60\x60\n") ? 4 : 0
  if (!text.startsWith(prefix, start)) return
  const classStart = start + prefix.length
  const errorClass = text.slice(classStart, classStart + 65).split("\n", 1)[0]
  if (allowed.has(errorClass) && text[classStart + errorClass.length] === "\n") return errorClass
}
