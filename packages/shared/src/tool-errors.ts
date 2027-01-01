import { safeManagementErrorDetail } from "./management.js"

export const TOOL_ERROR_CLASS_PREFIX = "Moyai tool error: "

export function isMcpArgumentParseFailure(line: string) {
  return /\bfailed to parse [a-z][\w.-]{0,63}: Client error: /i.test(line.trimStart().split(/\r?\n/, 1)[0])
}

// Credential names match inside longer names (client_secret) and as quoted
// JSON keys ("password":), and a URL's user:password@ part counts too. Paging
// and counting names (page_token, max_tokens) and reauthorization are not
// credentials, and the model needs the reason that follows them.
export const mcpCredentialMarker = /(?:(?<![a-z])(?:authorization|cookie)|api[_ -]?key|(?<!(?:page|next|continuation|cursor|sync|max|min|input|output|total|prompt|completion)[_-]?)token|secret|password|passwd|credential)s?["']?\s*[:=]|\bbearer\s*[:=]\s*\S|\b(?:bearer|basic)\s+\S|:\/\/[^\s\/@:]*:[^\s\/@]*@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)[\w.-]+/i
const MCP_ERROR_TEXT_LIMIT = 2000

// Text before the first credential marker, without the start of the name the
// marker sits in: "client_secret=…" leaves nothing, not "client_".
function beforeCredential(text: string) {
  let end = text.search(mcpCredentialMarker)
  if (end < 0) return text
  while (end > 0 && /[\w-]/.test(text[end - 1])) end--
  return text.slice(0, end)
}

// The connector's own error text for the model that made the call. It says
// which argument was wrong or why the upstream refused, so the model can fix
// the call in one step. Everything from the first credential marker on is
// dropped. Telemetry keeps the stricter safeMcpErrorDetail.
export function mcpErrorTextForCaller(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const text = beforeCredential(value).replace(/[^\P{C}\n\t]/gu, "").trim()
  if (text) return text.length > MCP_ERROR_TEXT_LIMIT ? text.slice(0, MCP_ERROR_TEXT_LIMIT - 1) + "…" : text
}

export function safeMcpErrorDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const line = beforeCredential(value.trimStart().split(/[\r\n\u2028\u2029]/, 1)[0])
    .replace(/^failed to [a-z ]{1,60}:\s*/i, "")
    .trimEnd()
  const detail = safeManagementErrorDetail(line)
  return detail && (detail.length > 200 ? detail.slice(0, 199) + "…" : detail)
}

export function isArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_(?:publish_artifact|publish_files|share_artifact)$/.test(name)
}

export function toolErrorContent(errorClass: string, message: string) {
  return { type: "text" as const, text: TOOL_ERROR_CLASS_PREFIX + errorClass + "\n" + message }
}

// A turn's MCP servers register only the tools that turn may use, so a model
// that remembers a tool from an earlier turn can call one that isn't there.
export const TOOL_UNAVAILABLE_ERROR_CLASS = "mcp.tool_unavailable"

export function toolUnavailableResult(name: string, options?: {
  reason?: string; alternative?: string; availableTools?: readonly string[]
}) {
  const reason = options?.reason ?? "It is not registered on this MCP server for this turn. It may belong to another server or have been available in an earlier turn."
  const alternative = options?.alternative ?? (options?.availableTools?.length
    ? "Available tools on this server: " + options.availableTools.join(", ") + "."
    : "Use another tool from the current turn's tool list, or finish without this tool and say what was left undone.")
  return {
    isError: true,
    content: [toolErrorContent(TOOL_UNAVAILABLE_ERROR_CLASS,
      `${name.slice(0, 128)} is unavailable in this turn. ${reason} ${alternative}`)],
  }
}

// manage_skills and manage_mcp failures keep the gateway's answer, so a caller
// can tell a limit to wait out from a request to change.
export const skillManagementErrorClasses = [
  "skills.management_invalid_request", "skills.management_access_denied", "skills.management_not_found",
  "skills.management_conflict", "skills.management_rate_limited", "skills.management_network_error",
  "skills.management_failed",
] as const
export type SkillManagementErrorClass = typeof skillManagementErrorClasses[number]

export function skillManagementErrorClass(status: number): SkillManagementErrorClass {
  if (status === 400 || status === 413 || status === 422) return "skills.management_invalid_request"
  if (status === 401 || status === 403) return "skills.management_access_denied"
  if (status === 404) return "skills.management_not_found"
  if (status === 409) return "skills.management_conflict"
  if (status === 429) return "skills.management_rate_limited"
  if (status === 502 || status === 503 || status === 504) return "skills.management_network_error"
  return "skills.management_failed"
}

// Knowledge tool failures keep their cause: the gateway's memory store did not
// answer, the caller cannot use that space, or the arguments were rejected.
export const knowledgeToolNames = ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge", "set_always_on"] as const
export const knowledgeToolErrorClasses = ["knowledge.unavailable", "knowledge.access_denied", "knowledge.invalid_arguments"] as const
export type KnowledgeToolErrorClass = typeof knowledgeToolErrorClasses[number]
