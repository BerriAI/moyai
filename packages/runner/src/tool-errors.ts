import { imageFailureReasons } from "@moyai/shared"

const imageLocalReasons = [
  "invalid_reference_input", "reference_unreadable", "relay_failed", "invalid_relay_response",
  "workspace_copy_failed", "cancelled",
] as const

type ImageErrorClass = `image.${keyof typeof imageFailureReasons | typeof imageLocalReasons[number]}`
const imageClasses = new Set<string>([
  ...Object.keys(imageFailureReasons), ...imageLocalReasons,
].map(reason => "image." + reason))

const computerErrorClasses = [
  "computer.desktop_busy", "computer.desktop_acquire_failed", "computer.desktop_action_failed",
  "computer.capture_failed", "computer.cancelled", "computer.browser_timeout",
  "computer.browser_action_failed", "computer.handoff_failed",
  "computer.desktop_observation_required", "computer.handoff_pending", "computer.desktop_closed",
] as const
export type ComputerErrorClass = typeof computerErrorClasses[number]
const computerClasses = new Set<string>(computerErrorClasses)

const toolClasses = new Map([
  ...["Computer", ...["browser", "desktop", "capture", "request_handoff"].map(tool => "Computer · " + tool)]
    .map(name => [name, computerClasses] as const),
  ["mcp__images__generate_image", imageClasses],
  ["images: generate_image", imageClasses],
])

const prefix = "Moyai tool error: "

export function failedTool(errorClass: ImageErrorClass | ComputerErrorClass, message: string) {
  return { isError: true, content: [{ type: "text" as const, text: prefix + errorClass + "\n" + message }] }
}

export function readToolErrorClass(name: string, text: string | undefined) {
  const classes = toolClasses.get(name)
  if (!classes || !text) return
  const start = text.startsWith("\x60\x60\x60\n") ? 4 : 0
  if (!text.startsWith(prefix, start)) return
  const classStart = start + prefix.length
  const errorClass = text.slice(classStart, classStart + 65).split("\n", 1)[0]
  if (classes.has(errorClass) && text[classStart + errorClass.length] === "\n") return errorClass
}
