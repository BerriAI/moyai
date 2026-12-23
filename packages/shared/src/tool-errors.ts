export const TOOL_ERROR_CLASS_PREFIX = "Moyai tool error: "

export function isArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_(?:publish_artifact|publish_files|share_artifact)$/.test(name)
}

export function toolErrorContent(errorClass: string, message: string) {
  return { type: "text" as const, text: TOOL_ERROR_CLASS_PREFIX + errorClass + "\n" + message }
}
