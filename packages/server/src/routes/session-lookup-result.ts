export const terminalSessionLookupInstruction = "A not_found_or_inaccessible result is final; do not retry or poll that session ID."

export function terminalSessionLookup() {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({
      code: "not_found_or_inaccessible",
      retryable: false,
      message: "Session not found or inaccessible. Do not retry or poll this session ID.",
    }) }],
  }
}
