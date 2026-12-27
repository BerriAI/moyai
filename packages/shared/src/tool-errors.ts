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

// Knowledge tool failures keep their cause: the gateway's memory store did not
// answer, the caller cannot use that space, or the arguments were rejected.
export const knowledgeToolNames = ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"] as const
export const knowledgeToolErrorClasses = ["knowledge.unavailable", "knowledge.access_denied", "knowledge.invalid_arguments"] as const
export type KnowledgeToolErrorClass = typeof knowledgeToolErrorClasses[number]
