import { JSONRPCRequestSchema, JSONRPCResponseSchema, ToolSchema, type Request, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GATEWAY_REQUEST_BYTES, type Automation, type BotMcpAccess } from "@moyai/shared"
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

// The MCP selection an automation session may use: the automation's saved
// selection (default "all", meaning the owner's connected tools) intersected
// with its bot's, keeping only the exact server and tool names both allow.
export function automationMcpAccess(
  automation: Pick<Automation, "ownerId" | "mcpAccess"> | null | undefined,
  ownerId: string,
  botAccess: BotMcpAccess | undefined,
): BotMcpAccess {
  if (!automation || automation.ownerId !== ownerId) return []
  return intersectMcpAccess(automation.mcpAccess ?? "all", botAccess ?? "all")
}

export function intersectMcpAccess(a: BotMcpAccess, b: BotMcpAccess): BotMcpAccess {
  if (a === "all") return b
  if (b === "all") return a
  const allowed = new Map(b.map(entry => [entry.serverId, new Set(entry.tools)]))
  return a.flatMap(entry => {
    const tools = entry.tools.filter(tool => allowed.get(entry.serverId)?.has(tool))
    return tools.length ? [{ serverId: entry.serverId, tools }] : []
  })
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
export async function selectedToolList(response: Response, selection: Selection, id: RequestId | undefined) {
  const allowed = new Set(selection.flatMap(entry => entry.tools))
  function filter(raw: unknown) {
    const { data } = JSONRPCResponseSchema.safeParse(raw)
    if (!data || data.id !== id) return
    if ("error" in data) return data
    const tools = listedTools.parse(data.result.tools).filter(tool => allowed.has(tool.name))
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
