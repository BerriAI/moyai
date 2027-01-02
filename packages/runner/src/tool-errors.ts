import { getSystemErrorMap } from "node:util"
import { githubActionFailures, githubChecksErrorClasses, imageFailureReasons, isArtifactTool, knowledgeToolErrorClasses, knowledgeToolNames, matchesGitHubToolErrorClass, moyaiApiErrorClassPattern, orchestrationToolErrorClasses, PLATFORM_TOOLS_CATALOG,
  slackToolErrorClasses, slackToolNames, TOOL_ERROR_CLASS_PREFIX as prefix, toolErrorContent } from "@moyai/shared"
import { artifactClasses, artifactResultErrorClass, type ArtifactErrorClass } from "./artifact-tool-errors.js"

const imageLocalReasons = [
  "invalid_reference_input", "reference_unreadable", "relay_failed", "invalid_relay_response",
  "workspace_copy_failed", "cancelled",
] as const

type ImageErrorClass = `image.${keyof typeof imageFailureReasons | typeof imageLocalReasons[number]}`
const slackFileErrorClasses = [
  "slack.file_invalid_metadata", "slack.file_invalid_destination", "slack.file_invalid_framing",
  "slack.file_request_id_conflict", "slack.file_slack_rejected",
  "slack.file_unreadable", "slack.file_access_denied", "slack.file_destination_not_found",
  "slack.file_missing_scope", "slack.file_rate_limited", "slack.file_delivery_unconfirmed", "slack.file_transfer_timeout",
  "slack.file_transfer_failed", "slack.file_permission_check_failed",
] as const
export type SlackFileErrorClass = typeof slackFileErrorClasses[number]
const imageClasses = new Set<string>([
  ...Object.keys(imageFailureReasons), ...imageLocalReasons,
].map(reason => "image." + reason))
const slackFileClasses = new Set<string>(slackFileErrorClasses)
const githubChecksClasses = new Set<string>(githubChecksErrorClasses)

// Publication failures split validation (the caller can fix the request),
// auth (the grant was refused) and delivery (Moyai chat did not store it).
const publicationErrorClasses = [
  "publication.invalid_path", "publication.unreadable", "publication.too_large", "publication.unsupported_type",
  "publication.invalid_metadata", "publication.file_changed", "publication.unavailable", "publication.auth_failed",
  "publication.rejected", "publication.delivery_unconfirmed", "publication.transfer_failed",
] as const
export type PublicationErrorClass = typeof publicationErrorClasses[number]
const publicationClasses = new Set<string>(publicationErrorClasses)

const waitErrorClasses = ["wait.invalid_watch_input", "wait.watch_capacity", "wait.watch_file_rejected", "wait.watch_cancelled"] as const
export type WaitErrorClass = typeof waitErrorClasses[number]
const waitClasses = new Set<string>(waitErrorClasses)

const voiceErrorClasses = ["voice.unavailable", "voice.cancelled"] as const
export type VoiceErrorClass = typeof voiceErrorClasses[number]
const voiceClasses = new Set<string>(voiceErrorClasses)

const skillsErrorClasses = [
  "skills.access_denied", "skills.not_found", "skills.rate_limited", "skills.hub_unavailable",
  "skills.archive_invalid", "skills.load_failed", "skills.invalid_name",
] as const
export type SkillsErrorClass = typeof skillsErrorClasses[number]
const skillsClasses = new Set<string>(skillsErrorClasses)

// A no_match is the agent naming a vault, item or field that does not resolve.
// A cancelled lookup is the turn ending first.
const onePasswordErrorClasses = [
  "onepassword.no_match", "onepassword.unavailable", "onepassword.lookup_failed", "onepassword.cancelled",
  "onepassword.access_denied", "onepassword.invalid_request", "onepassword.upstream_error",
] as const
export type OnePasswordErrorClass = typeof onePasswordErrorClasses[number]
const onePasswordClasses = new Set<string>(onePasswordErrorClasses)

const slackAvatarErrorClasses = [
  "slack.avatar_invalid_arguments", "slack.avatar_access_denied", "slack.avatar_user_not_found",
  "slack.avatar_missing_scope", "slack.avatar_rate_limited", "slack.avatar_transfer_failed",
  "slack.avatar_interrupted",
] as const
const browserErrorClasses = [
  "computer.browser_navigation_timeout", "computer.browser_navigation_network_error",
  "computer.browser_navigation_failed", "computer.browser_network_error",
  "computer.browser_locator_timeout", "computer.browser_locator_not_found", "computer.browser_locator_ambiguous", "computer.browser_element_detached",
  "computer.browser_element_not_actionable", "computer.browser_frame_unavailable", "computer.browser_target_closed",
  "computer.browser_snapshot_timeout", "computer.browser_snapshot_failed",
] as const
export type BrowserErrorClass = typeof browserErrorClasses[number]
const browserOperations = [
  "input.validate", "desktop.acquire", "display.page", "page.bringToFront", "context.newPage",
  "page.goto", "page.close", "page.goBack", "mouse.wheel", "keyboard.press", "locator.click",
  "locator.getAttribute", "locator.fill", "locator.selectOption", "locator.evaluateAll",
  "page.title", "page.ariaSnapshot",
] as const
export type BrowserOperation = typeof browserOperations[number]
const browserOperationSet = new Set<string>(browserOperations)
const browserFailurePattern = /^Browser failure: ([A-Za-z.]+) \(([^\r\n]{1,72})\)$/
const browserFailureCauses = new Set([
  "AbortError", "BrowserActionError", "BrowserDeadlineError", "Error", "NetworkError",
  "PasswordCheckTimeoutError", "TargetClosedError", "TimeoutError", "TypeError", "UnknownError",
  "ERR_INVALID_URL", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
])

export function isBrowserFailureCause(cause: string) {
  return browserFailureCauses.has(cause) || /^(?:HTTP [45]\d{2}|net::ERR_[A-Z0-9_]{1,64})$/.test(cause)
}

export function readBrowserFailure(text: string, errorClass: string) {
  // ACP adapters can strip structured MCP fields and fence the text result.
  const start = text.startsWith("```\n") ? 4 : 0
  if (!text.startsWith(prefix + errorClass + "\n", start)) return
  const [, , diagnostic] = text.slice(start, start + 1024).split(/\r?\n/, 4)
  const match = diagnostic && browserFailurePattern.exec(diagnostic)
  if (match && browserOperationSet.has(match[1]) && isBrowserFailureCause(match[2])) {
    return { operation: match[1], cause: match[2] }
  }
}

const computerErrorClasses = [
  "computer.desktop_busy", "computer.desktop_acquire_failed", "computer.desktop_action_failed",
  "computer.capture_failed", "computer.capture_network_error", "computer.narration_unavailable", "computer.cancelled", "computer.browser_timeout",
  "computer.browser_action_failed", "computer.handoff_failed",
  "computer.desktop_observation_required", "computer.handoff_pending", "computer.desktop_closed",
  "computer.desktop_app_unavailable", "computer.desktop_state_required", "computer.desktop_invalid_arguments",
] as const
export type ComputerErrorClass = typeof computerErrorClasses[number]
const computerClasses = new Set<string>(computerErrorClasses)

type ToolErrorClass = ImageErrorClass | SlackFileErrorClass | ArtifactErrorClass | ComputerErrorClass | WaitErrorClass | VoiceErrorClass |
  typeof slackAvatarErrorClasses[number] | BrowserErrorClass | SkillsErrorClass | OnePasswordErrorClass | PublicationErrorClass

const slackAvatarClasses = new Set<string>(slackAvatarErrorClasses)
const browserClasses = new Set<string>([...browserErrorClasses, ...computerErrorClasses])
const toolClasses = new Map([
  ["mcp__images__generate_image", imageClasses],
  ["images: generate_image", imageClasses],
  ["mcp__wait__wait_for_task", waitClasses],
  ["wait: wait_for_task", waitClasses],
  ["mcp__voice__speak", voiceClasses],
  ["voice: speak", voiceClasses],
  ["mcp__slack_files__send_file", slackFileClasses],
  ["slack_files: send_file", slackFileClasses],
  ["mcp__moyai__github_pr_checks", githubChecksClasses],
  ["moyai: github_pr_checks", githubChecksClasses],
  ["mcp__slack_files__download_profile_picture", slackAvatarClasses],
  ["slack_files: download_profile_picture", slackAvatarClasses],
  ["mcp__computer__browser", browserClasses],
  ["Computer · browser", browserClasses],
  ...["Computer", "Computer · desktop", "Computer · capture", "Computer · request_handoff"]
    .map(name => [name, computerClasses] as const),
  ...["load_skill", "search_skills"].flatMap(name =>
    [["mcp__skills__" + name, skillsClasses], ["skills: " + name, skillsClasses], ["skills · " + name, skillsClasses]] as const),
  ...["list_onepassword", "use_onepassword_field"].flatMap(name =>
    [["mcp__onepassword__" + name, onePasswordClasses], ["onepassword: " + name, onePasswordClasses], ["onepassword · " + name, onePasswordClasses]] as const),
  ...["attach_file", "send_file", "publish_preview"].flatMap(name =>
    [["mcp__publications__" + name, publicationClasses], ["publications: " + name, publicationClasses], ["publications · " + name, publicationClasses]] as const),
])
for (const [action, reasons] of Object.entries(githubActionFailures)) {
  const classes = new Set(reasons.map(reason => `github.${action}_${reason}`))
  toolClasses.set("mcp__moyai__github_" + action, classes)
  toolClasses.set("moyai: github_" + action, classes)
}

const slackClasses = new Set<string>(slackToolErrorClasses)
for (const name of Object.values(slackToolNames)) {
  toolClasses.set("mcp__slack__" + name, slackClasses)
  toolClasses.set("slack: " + name, slackClasses)
}

const knowledgeClasses = new Set<string>(knowledgeToolErrorClasses)
for (const name of knowledgeToolNames) {
  toolClasses.set("mcp__knowledge__" + name, knowledgeClasses)
  toolClasses.set("knowledge: " + name, knowledgeClasses)
  toolClasses.set("knowledge · " + name, knowledgeClasses)
}

const orchestrationClasses = new Set<string>(orchestrationToolErrorClasses)
for (const feature of Object.values(PLATFORM_TOOLS_CATALOG.features)) {
  for (const { name } of feature.tools) {
    toolClasses.set("mcp__orchestration__" + name, orchestrationClasses)
    toolClasses.set("orchestration: " + name, orchestrationClasses)
  }
}

// The user or the end of the turn stopped these calls. The tool did not fail.
const cancelledClasses = new Set<string>(["computer.cancelled", "onepassword.cancelled", "image.cancelled", "wait.watch_cancelled", "voice.cancelled"])

export function isCancelledToolClass(errorClass: string | undefined) {
  return !!errorClass && cancelledClasses.has(errorClass)
}

const maxClassLength = 128

export function failedTool(errorClass: ToolErrorClass, message: string) {
  return { isError: true, content: [toolErrorContent(errorClass, message)] }
}

function isArtifactCall(name: string) {
  return isArtifactTool(/^(?:mcp__litellm__|litellm: )(.+)$/.exec(name)?.[1])
}

export function readToolErrorClass(name: string, text: string | undefined) {
  const artifact = isArtifactCall(name)
  const classes = artifact ? artifactClasses : toolClasses.get(name)
  if (!text) return
  // Claude Code wraps some failed MCP results in a code fence.
  const fence = "```\n"
  const start = text.startsWith(fence) ? fence.length : 0
  if (!text.startsWith(prefix, start)) {
    if (artifact) return artifactResultErrorClass(text.slice(start, start + 240).split("\n", 1)[0])
    return
  }
  const classStart = start + prefix.length
  const errorClass = text.slice(classStart, classStart + maxClassLength + 1).split("\n", 1)[0]
  if (text[classStart + errorClass.length] !== "\n") return
  if (classes?.has(errorClass) || matchesGitHubToolErrorClass(name, errorClass) ||
      ((name === "mcp__orchestration__moyai_api" || name === "orchestration: moyai_api") && moyaiApiErrorClassPattern.test(errorClass))) {
    return errorClass
  }
}

const invalidArgumentsMarker = /\bInvalid arguments for tool [\w.-]{1,128}: /
const invalidArgumentIssue = /^(.{1,200}) at ([A-Za-z_]\w*(?:\.\w+|\[\d+\])*)$/
const maxInvalidArgumentIssues = 3
const piValidationMarker = /^(?:Error: )?Validation failed for tool "[\w.-]{1,128}":\r?\n/
const piInvalidJsonMarker = /^(?:Error: )?Invalid arguments for tool "[\w.-]{1,128}": /
const piIssueType = /^(?:must be (\w+)$|expected (\w+), got \w+$)/
const piSchemaTypes = new Set(["array", "bigint", "boolean", "bytes", "integer", "null", "number", "object", "string", "undefined"])
const piIssueBound = /^(?:must be|expected) ([<>]=? -?\d{1,16}(?:\.\d{1,16})?(?:e[+-]?\d{1,3})?)$/i

// A name under another name can be a key the caller chose in a map, not a
// schema field. Only the top-level field, array indexes and a letters-only
// field of an array item are kept. The rest of the path becomes "*".
function schemaFieldPath(path: string) {
  const parts = path.match(/^\w+|\.\w+|\[\d+\]/g) ?? []
  let kept = parts[0] ?? ""
  for (let i = 1; i < parts.length; i++) {
    const index = parts[i].startsWith("[")
    if (!index && !(parts[i - 1].startsWith("[") && /^\.[A-Za-z_]{1,32}$/.test(parts[i]))) return kept + ".*"
    kept += parts[i]
  }
  return kept
}

function piIssueReason(message: string) {
  if (message === "missing") return "required"
  if (/^(?:expected one of |must be equal to one of the allowed values$)/.test(message)) return "invalid enum"
  if (/^(?:expected (?:to match|format)|must match (?:pattern|format)) /.test(message)) return "invalid format"
  const type = piIssueType.exec(message)
  const expected = type?.[1] ?? type?.[2]
  if (expected && piSchemaTypes.has(expected)) return "expected " + expected
  const bound = piIssueBound.exec(message)
  return bound ? "expected " + bound[1] : "invalid"
}

export function readPiInvalidArguments(text: string): { detail?: string } | undefined {
  const json = piInvalidJsonMarker.exec(text)
  if (json) {
    const message = text.slice(json[0].length).split(/\r?\n/, 1)[0]
    return { detail: message === "Tool arguments must be a JSON object" ? "arguments: expected object" : "arguments: invalid JSON" }
  }
  const marker = piValidationMarker.exec(text)
  if (!marker) return
  const fields: string[] = []
  for (const line of text.slice(marker[0].length).split(/\r?\n/, maxInvalidArgumentIssues)) {
    if (!line.startsWith("  - ")) break
    if (/: (?:unknown field|invalid property name|must NOT have additional properties)$/.test(line)) {
      fields.push("arguments: unexpected field")
      continue
    }
    const issue = /^  - ([A-Za-z_]\w*(?:\.\w+)*): (.+)$/.exec(line)
    if (!issue || issue[1].length > 64) break
    const [, path, message] = issue
    const field = path === "root" ? "" : path.replace(/\.(\d+)(?=\.|$)/g, "[$1]")
    const required = /^must have required property '([A-Za-z_]\w{0,63})'$/.exec(message)
    if (required) {
      fields.push(schemaFieldPath(field ? field + "." + required[1] : required[1]) + ": required")
    } else {
      fields.push((field ? schemaFieldPath(field) : "arguments") + ": " + piIssueReason(message))
    }
  }
  return fields.length ? { detail: fields.join("; ") } : {}
}

/**
 * Safe field paths and constraints from an input-schema rejection.
 */
export function invalidArgumentFields(text: string) {
  const pi = readPiInvalidArguments(text)
  if (pi) return pi.detail
  const marker = invalidArgumentsMarker.exec(text)
  if (!marker) return
  const fields: string[] = []
  for (const line of text.slice(marker.index + marker[0].length).split("\n", maxInvalidArgumentIssues)) {
    const issue = invalidArgumentIssue.exec(line.trimEnd())
    if (!issue || issue[2].length > 64) break
    const types = /^Expected (\w{1,32}), received (\w{1,32})$/.exec(issue[1])
    const bound = /^Number must be (less|greater) than (or equal to )?(-?\d{1,16})$/.exec(issue[1])
    fields.push(schemaFieldPath(issue[2]) + ": " + (issue[1] === "Required" ? "required"
      : types ? `expected ${types[1]}, received ${types[2]}`
      : bound ? `expected ${bound[1] === "less" ? "<" : ">"}${bound[2] ? "=" : ""}${bound[3]}` : "invalid"))
  }
  return fields.length ? fields.join("; ") : undefined
}

type BuiltinTool = "Read" | "WebSearch" | "WebFetch" | "TaskStop"

// Harness built-in tools whose failures are classified from their error text.
// OpenCode names the same tools in lowercase.
const BUILTIN_TOOLS = new Map<string, BuiltinTool>([
  ["Read", "Read"], ["WebSearch", "WebSearch"], ["WebFetch", "WebFetch"], ["TaskStop", "TaskStop"],
  ["read", "Read"], ["websearch", "WebSearch"], ["webfetch", "WebFetch"],
])

/**
 * The failure class of a harness built-in tool call, or undefined when the
 * tool is not one of them.
 */
export function builtinToolErrorClass(name: string, signals: string[]) {
  const builtin = BUILTIN_TOOLS.get(name)
  if (!builtin) return
  for (const text of signals) {
    const errorClass = readBuiltinToolErrorClass(builtin, text)
    if (errorClass) return errorClass
  }
  return builtin === "Read" ? "read.failed" : builtin === "WebSearch" ? "web_search.failed" : builtin === "WebFetch" ? "web_fetch.failed" : "task_stop.failed"
}

function readBuiltinToolErrorClass(name: BuiltinTool, text: string) {
  if (name === "TaskStop") {
    // The harness refuses to stop a background task that already ended or that
    // it no longer tracks. Nothing was left running, but the call did fail.
    if (/\b(?:is not running|not (?:currently )?running|already (?:completed|stopped|finished|exited|killed))\b/i.test(text)) return "task_stop.not_running"
    if (/\bno (?:task|shell|agent) found\b/i.test(text)) return "task_stop.not_found"
    return
  }
  if (name === "Read") {
    if (/\b(?:ENOENT|no such file or directory|file (?:does not exist|not found))\b/i.test(text)) return "read.not_found"
    if (/\b(?:EISDIR|is a directory)\b/i.test(text)) return "read.is_directory"
    if (/\b(?:EACCES|EPERM|permission denied|access denied)\b/i.test(text)) return "read.permission_denied"
    if (/\b(?:file too large|file (?:is )?too (?:large|big)|exceeds (?:the )?maximum allowed (?:size|tokens?))\b/i.test(text)) return "read.too_large"
    if (/\b(?:EINVAL|invalid (?:arguments?|parameters?|input|offset|limit)|validation (?:error|failed))\b/i.test(text)) return "read.invalid_arguments"
  } else if (name === "WebFetch") {
    // A system error code names the failure exactly, so it wins over any wording.
    if (/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT)\b/.test(text)) return "web_fetch.timeout"
    if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/.test(text)) return "web_fetch.network_error"
    // The error text can repeat the requested URL or host. Drop them so a host
    // such as "timeout.example" cannot choose the class.
    const words = text.replace(/\b[a-z][a-z\d+.-]*:\/\/\S*/gi, " ").replace(/\b(?:[a-z\d-]+\.)+[a-z][a-z\d-]*\S*/gi, " ")
    if (/\b(?:HTTP(?:\/\d(?:\.\d)?)? (?:status )?429|status code 429|rate[ -]limit(?:ed|ing)?|too many requests)\b/i.test(words)) return "web_fetch.rate_limited"
    if (/\b(?:timed out|timeout|deadline exceeded)\b/i.test(words)) return "web_fetch.timeout"
    if (/\b(?:network error|fetch failed|failed to (?:fetch|connect)|socket hang up|connection (?:refused|reset|closed|failed))\b/i.test(words)) return "web_fetch.network_error"
    if (/\b(?:unable to (?:fetch from|verify if domain)|(?:domain|host|url) (?:is )?(?:blocked|not allowed)|blocked by)\b/i.test(words)) return "web_fetch.blocked"
    if (/\b(?:invalid (?:arguments?|parameters?|input|url)|validation (?:error|failed)|url (?:is )?required)\b/i.test(words)) return "web_fetch.invalid_arguments"
  } else {
    if (/\b(?:HTTP(?:\/\d(?:\.\d)?)? (?:status )?429|rate[ -]limit(?:ed|ing)?|too many requests|quota exceeded)\b/i.test(text)) return "web_search.rate_limited"
    if (/\b(?:timed out|timeout|deadline exceeded|ETIMEDOUT)\b/i.test(text)) return "web_search.timeout"
    if (/\b(?:network error|fetch failed|failed to (?:fetch|connect)|connection (?:refused|reset|closed|failed)|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b/i.test(text)) return "web_search.network_error"
    if (/\b(?:invalid (?:arguments?|parameters?|input|query)|validation (?:error|failed)|query (?:is )?required)\b/i.test(text)) return "web_search.invalid_arguments"
  }
}
