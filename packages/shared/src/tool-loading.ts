/**
 * Claude Code defers MCP tool schemas behind its tool search: the model sees
 * only a tool's name until it searches for it, and a prompt that names the
 * tool gets a first call with no arguments. A tool that lists this in its
 * `_meta` is sent with its schema from the first request instead. Other
 * harnesses ignore it.
 * https://code.claude.com/docs/en/mcp#mark-a-tool-to-load-upfront-or-stay-deferred
 */
export const ALWAYS_LOAD_TOOL_META = { "anthropic/alwaysLoad": true } as const

type ToolServer = { registerTool(name: string, config: { _meta?: Record<string, unknown> }, ...handler: never[]): unknown }

/**
 * Marks every tool registered on `server` after this call to load upfront.
 * Only for the small first-party servers whose tools prompts name directly:
 * each marked schema is in the context of every turn.
 */
export function alwaysLoadTools<T extends ToolServer>(server: T): T {
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown
  server.registerTool = ((name: string, config: { _meta?: Record<string, unknown> }, ...handler: unknown[]) =>
    registerTool(name, { ...config, _meta: { ...config._meta, ...ALWAYS_LOAD_TOOL_META } }, ...handler)) as T["registerTool"]
  return server
}
