import { imageFailureReasons } from "@moyai/shared"
import { artifactClasses, artifactResultErrorClass, isArtifactTool, type ArtifactErrorClass } from "./artifact-tool-errors.js"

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

const prefix = "Moyai tool error: "

export function failedTool(errorClass: ImageErrorClass | ArtifactErrorClass, message: string) {
  return { isError: true, content: [{ type: "text" as const, text: prefix + errorClass + "\n" + message }] }
}

function isArtifactCall(name: string) {
  return isArtifactTool(/^(?:mcp__litellm__|litellm: )(.+)$/.exec(name)?.[1])
}

export function defaultToolErrorClass(name: string) {
  if (isArtifactCall(name)) return "artifact.upstream_error"
}

export function readToolErrorClass(name: string, text: string | undefined) {
  const artifact = isArtifactCall(name)
  const classes = artifact ? artifactClasses : toolClasses.get(name)
  if (!classes || !text) return
  const start = text.startsWith("\x60\x60\x60\n") ? 4 : 0
  if (!text.startsWith(prefix, start)) {
    if (artifact) return artifactResultErrorClass(text.slice(start, start + 240).split("\n", 1)[0])
    return
  }
  const classStart = start + prefix.length
  const errorClass = text.slice(classStart, classStart + 65).split("\n", 1)[0]
  if (classes.has(errorClass) && text[classStart + errorClass.length] === "\n") return errorClass
}
