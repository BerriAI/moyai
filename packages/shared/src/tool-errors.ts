export const TOOL_ERROR_CLASS_PREFIX = "Moyai tool error: "

export function toolErrorContent(errorClass: string, message: string) {
  return { type: "text" as const, text: TOOL_ERROR_CLASS_PREFIX + errorClass + "\n" + message }
}
