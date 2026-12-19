import { imageFailureReasons } from "@moyai/shared"

const imageLocalReasons = [
  "invalid_reference_input", "reference_unreadable", "relay_failed", "invalid_relay_response",
  "workspace_copy_failed", "cancelled",
] as const

type ImageErrorClass = `image.${keyof typeof imageFailureReasons | typeof imageLocalReasons[number]}`
const waitErrorClasses = ["wait.invalid_watch_input", "wait.watch_capacity", "wait.watch_file_rejected", "wait.watch_cancelled"] as const
export type WaitErrorClass = typeof waitErrorClasses[number]
const waitClasses = new Set<string>(waitErrorClasses)
const imageClasses = new Set<string>([
  ...Object.keys(imageFailureReasons), ...imageLocalReasons,
].map(reason => "image." + reason))

const toolClasses = new Map([
  ["mcp__images__generate_image", imageClasses],
  ["images: generate_image", imageClasses],
  ["mcp__wait__wait_for_task", waitClasses],
  ["wait: wait_for_task", waitClasses],
])

const prefix = "Moyai tool error: "

export function failedTool(errorClass: ImageErrorClass | WaitErrorClass, message: string) {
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
