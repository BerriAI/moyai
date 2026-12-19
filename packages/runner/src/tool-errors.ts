import { imageFailureReasons, TOOL_ERROR_CLASS_PREFIX as prefix, toolErrorContent,
  PLATFORM_TOOLS_CATALOG, orchestrationToolErrorClasses } from "@moyai/shared"

const imageLocalReasons = [
  "invalid_reference_input", "reference_unreadable", "relay_failed", "invalid_relay_response",
  "workspace_copy_failed", "cancelled",
] as const

type ImageErrorClass = `image.${keyof typeof imageFailureReasons | typeof imageLocalReasons[number]}`
const imageClasses = new Set<string>([
  ...Object.keys(imageFailureReasons), ...imageLocalReasons,
].map(reason => "image." + reason))

const toolClasses = new Map([
  ["mcp__images__generate_image", imageClasses],
  ["images: generate_image", imageClasses],
])

const orchestrationClasses = new Set<string>(orchestrationToolErrorClasses)
for (const feature of Object.values(PLATFORM_TOOLS_CATALOG.features)) {
  for (const { name } of feature.tools) {
    toolClasses.set("mcp__orchestration__" + name, orchestrationClasses)
    toolClasses.set("orchestration: " + name, orchestrationClasses)
  }
}

export function failedTool(errorClass: ImageErrorClass, message: string) {
  return { isError: true, content: [toolErrorContent(errorClass, message)] }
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
