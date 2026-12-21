import { JSONRPCRequestSchema, JSONRPCResponseSchema, ToolSchema, type Request, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GATEWAY_REQUEST_BYTES, type BotMcpAccess } from "@moyai/shared"
import { EventSourceParserStream } from "eventsource-parser/stream"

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

// MCP Streamable HTTP allows either JSON or SSE. Return just the matching
// JSON-RPC response, preserving pagination and the gateway's tool schemas.
export async function selectedToolList(response: Response, selection: Selection | undefined, id: RequestId | undefined) {
  const allowed = selection && new Set(selection.flatMap(entry => entry.tools))
  function filter(raw: unknown) {
    const { data } = JSONRPCResponseSchema.safeParse(raw)
    if (!data || data.id !== id) return
    if ("error" in data) return data
    // The run-scoped Knowledge server binds the correct actor and bot. Hide
    // LiteLLM's unbound copy, including when the gateway offers all built-ins.
    const tools = listedTools.parse(data.result.tools).filter(tool => {
      const schema = tool.inputSchema as { properties?: { litellm_tool_target?: { const?: string } } }
      return schema?.properties?.litellm_tool_target?.const !== "litellm_memory" && (!allowed || allowed.has(tool.name))
    })
    return { ...data, result: { ...data.result, tools } }
  }
  if (response.body && response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    const events = response.body.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({ maxBufferSize: GATEWAY_REQUEST_BYTES }))
    for await (const event of events) {
      if (!event.data) continue
      const message = filter(JSON.parse(event.data))
      if (message) return message
    }
  } else {
    const message = filter(await response.json())
    if (message) return message
  }
  throw new Error("Missing gateway MCP tool list.")
}
