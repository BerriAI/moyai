import { githubChecksErrorClasses, imageFailureReasons, TOOL_ERROR_CLASS_PREFIX as prefix, toolErrorContent } from "@moyai/shared"

const imageLocalReasons = [
  "invalid_reference_input", "reference_unreadable", "relay_failed", "invalid_relay_response",
  "workspace_copy_failed", "cancelled",
] as const

type ImageErrorClass = `image.${keyof typeof imageFailureReasons | typeof imageLocalReasons[number]}`
const slackFileErrorClasses = [
  "slack.file_invalid_metadata", "slack.file_unreadable", "slack.file_access_denied", "slack.file_destination_not_found",
  "slack.file_missing_scope", "slack.file_rate_limited", "slack.file_delivery_unconfirmed", "slack.file_transfer_timeout",
  "slack.file_transfer_failed", "slack.file_permission_check_failed",
] as const
export type SlackFileErrorClass = typeof slackFileErrorClasses[number]
const imageClasses = new Set<string>([
  ...Object.keys(imageFailureReasons), ...imageLocalReasons,
].map(reason => "image." + reason))
const slackFileClasses = new Set<string>(slackFileErrorClasses)
const githubChecksClasses = new Set<string>(githubChecksErrorClasses)

const toolClasses = new Map([
  ["mcp__images__generate_image", imageClasses],
  ["images: generate_image", imageClasses],
  ["mcp__slack_files__send_file", slackFileClasses],
  ["slack_files: send_file", slackFileClasses],
  ["mcp__moyai__github_pr_checks", githubChecksClasses],
  ["moyai: github_pr_checks", githubChecksClasses],
])

const maxClassLength = Math.max(...[...toolClasses.values()].flatMap(classes => [...classes].map(value => value.length)))

export function failedTool(errorClass: ImageErrorClass | SlackFileErrorClass, message: string) {
  return { isError: true, content: [toolErrorContent(errorClass, message)] }
}

export function readToolErrorClass(name: string, text: string | undefined) {
  const classes = toolClasses.get(name)
  if (!classes || !text) return
  // Claude Code wraps some failed MCP results in a code fence.
  const fence = "```\n"
  const start = text.startsWith(fence) ? fence.length : 0
  if (!text.startsWith(prefix, start)) return
  const classStart = start + prefix.length
  const errorClass = text.slice(classStart, classStart + maxClassLength + 1).split("\n", 1)[0]
  if (classes.has(errorClass) && text[classStart + errorClass.length] === "\n") return errorClass
}
