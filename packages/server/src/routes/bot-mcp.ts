import { JSONRPCRequestSchema, JSONRPCResponseSchema, ToolSchema, type Request, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GATEWAY_REQUEST_BYTES, type BotMcpAccess } from "@moyai/shared"
import { EventSourceParserStream } from "eventsource-parser/stream"

// Agents already have session tools bound to their own turn's access. Moyai's external
// server, registered on the gateway as `moyai`, would act with all of its owner's.
export const isManagementTool = (name: unknown) => typeof name === "string" && name.startsWith("moyai-")

const MANAGEMENT_SERVER = "moyai"

function declarations(body: unknown): Record<string, unknown>[] {
  if (!body || typeof body !== "object") return []
  const listed = (key: string) => key in body && Array.isArray(Reflect.get(body, key)) ? Reflect.get(body, key) as unknown[] : []
  return [...listed("mcp_servers"), ...listed("tools").filter(tool => !!tool && typeof tool === "object" && "type" in tool
    && (tool.type === "mcp" || tool.type === "mcp_toolset"))].filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
}

/**
 * Whether an inline MCP declaration has LiteLLM serve Moyai's external server, whose tools LiteLLM would then run
 * itself, out of sight of `isManagementTool`. Reads `server_url` the way LiteLLM does: any address starting
 * `litellm_proxy` is the whole gateway unless it goes on `/mcp/<name>`, and any URL ending `/mcp/<name>` is that
 * server. This gives the agent a clear refusal. The lock is the server itself: it refuses every request that
 * carries a session's `x-moyai-session-id`, however the gateway was told to reach it, by ID or group included.
 */
export function reachesManagementServer(body: unknown) {
  return declarations(body).some(entry => ["server_url", "url"].some(key => {
    const value = Reflect.get(entry, key)
    if (typeof value !== "string") return false
    const url = value.trim().toLowerCase()
    const gateway = url.startsWith("litellm_proxy")
    if (gateway && !url.startsWith("litellm_proxy/mcp/")) return true
    const name = gateway || /^https?:\/\/.+\/mcp\/[^/]+$/s.test(url) ? url.split("/").at(-1) : undefined
    return name === MANAGEMENT_SERVER
  }))
}

type Selection = Exclude<BotMcpAccess, "all">
// Notifications omit the request ID.
export const mcpRequest = JSONRPCRequestSchema.partial({ id: true })
const listedTools = ToolSchema.pick({ name: true }).loose().array()

// Inline MCP declarations ask LiteLLM to run tools outside the MCP relay.
export function hasInlineMcp(body: unknown) {
  if (!body || typeof body !== "object") return false
  if ("mcp_servers" in body && Array.isArray(body.mcp_servers) && body.mcp_servers.length) return true
  return "tools" in body && Array.isArray(body.tools) && body.tools.some((tool: unknown) =>
    tool && typeof tool === "object" && "type" in tool && (tool.type === "mcp" || tool.type === "mcp_toolset"))
}

// Never send an empty x-mcp-servers header. The gateway treats it as all.
export function botMcpServers(selection: Selection, request?: Request) {
  switch (request?.method) {
    case "tools/call": {
      const name = request.params?.name
      return typeof name === "string" ? selection.find(entry => entry.tools.includes(name))?.serverId : undefined
    }
    case "initialize":
    case "notifications/initialized":
    case "notifications/cancelled":
    case "ping":
    case "tools/list":
      return selection.map(entry => entry.serverId).join(",")
  }
}

// MCP Streamable HTTP allows either JSON or SSE, and an SSE stream need not
// close after its response. Return the first message `pick` accepts and stop
// reading there.
async function firstMessage<T>(response: Response, pick: (raw: unknown) => T | undefined) {
  if (response.body && response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    const events = response.body.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({ maxBufferSize: GATEWAY_REQUEST_BYTES }))
    for await (const event of events) {
      if (!event.data) continue
      const message = pick(JSON.parse(event.data))
      if (message) return message
    }
    return undefined
  }
  return pick(await response.json())
}

// The JSON-RPC response to request `id`, whether the gateway answered with
// JSON or SSE.
export async function jsonRpcReply(response: Response, id: RequestId) {
  const message = await firstMessage(response, raw => {
    const { data } = JSONRPCResponseSchema.safeParse(raw)
    return data?.id === id ? data : undefined
  })
  if (!message) throw new Error("Missing gateway MCP response.")
  return message
}

// Return just the matching JSON-RPC response, preserving pagination and the
// gateway's tool schemas.
export async function selectedToolList(response: Response, selection: Selection | undefined, id: RequestId | undefined) {
  const allowed = selection && new Set(selection.flatMap(entry => entry.tools))
  const message = await firstMessage(response, raw => {
    const { data } = JSONRPCResponseSchema.safeParse(raw)
    if (!data || data.id !== id) return
    if ("error" in data) return data
    // The run-scoped Knowledge server binds the correct actor and bot. Hide
    // LiteLLM's unbound copy, including when the gateway offers all built-ins.
    const tools = listedTools.parse(data.result.tools).filter(tool => {
      const schema = tool.inputSchema as { properties?: { litellm_tool_target?: { const?: string } } }
      return schema?.properties?.litellm_tool_target?.const !== "litellm_memory" && !isManagementTool(tool.name) && (!allowed || allowed.has(tool.name))
    })
    return { ...data, result: { ...data.result, tools } }
  })
  if (message) return message
  throw new Error("Missing gateway MCP tool list.")
}
