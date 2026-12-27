export const TOOL_ERROR_CLASS_PREFIX = "Moyai tool error: "

export function isArtifactTool(name: unknown) {
  return typeof name === "string" && /^(?:(?:artifacts|litellm_artifacts)[-/])?litellm_(?:publish_artifact|publish_files|share_artifact)$/.test(name)
}

export function toolErrorContent(errorClass: string, message: string) {
  return { type: "text" as const, text: TOOL_ERROR_CLASS_PREFIX + errorClass + "\n" + message }
}

// A turn's MCP servers register only the tools that turn may use, so a model
// that remembers a tool from an earlier turn can call one that isn't there.
export const TOOL_UNAVAILABLE_ERROR_CLASS = "mcp.tool_unavailable"

export function toolUnavailableResult(name: string) {
  return {
    isError: true,
    content: [toolErrorContent(TOOL_UNAVAILABLE_ERROR_CLASS,
      `${name.slice(0, 128)} is unavailable in this turn. A turn can call only the tools in its own tool list, and an earlier turn in this session may have had more. Retrying will not help: finish without it and say what was left undone.`)],
  }
}

// Knowledge tool failures keep their cause: the gateway's memory store did not
// answer, the caller cannot use that space, or the arguments were rejected.
export const knowledgeToolNames = ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"] as const
export const knowledgeToolErrorClasses = ["knowledge.unavailable", "knowledge.access_denied", "knowledge.invalid_arguments"] as const
export type KnowledgeToolErrorClass = typeof knowledgeToolErrorClasses[number]
