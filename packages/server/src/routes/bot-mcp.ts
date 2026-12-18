import { JSONRPCRequestSchema, JSONRPCResponseSchema, ToolSchema, type Request, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GATEWAY_REQUEST_BYTES, type Automation, type BotMcpAccess, type SkillRef } from "@moyai/shared"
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

// The gateway access a run in an automation's session gets: nothing by
// default, and at most what the owner saved on the automation, never exceeding
// its bot's selection. Sessions without an automation keep today's behavior
// (the chat gate plus the bot's selection). Interactive turns still pick
// skills by mention; unattended runs get the automation's pinned skills.
export function turnGatewayGrants(input: {
  allowTools: boolean
  userId: string
  automation?: Pick<Automation, "ownerId" | "mcpAccess" | "skills"> | null
  botAccess?: BotMcpAccess
}): { allowMcp: boolean; skills?: SkillRef[]; effective: BotMcpAccess | null } {
  const botAccess = input.botAccess ?? "all"
  const automation = input.automation?.ownerId === input.userId ? input.automation : null
  if (!automation) return { allowMcp: input.allowTools, effective: input.automation ? null : botAccess }
  const effective = intersectMcpAccess(automation.mcpAccess, botAccess)
  const skills = !input.allowTools && automation.skills.length ? automation.skills : undefined
  const allowMcp = input.allowTools || Boolean(skills) || Boolean(effective && (effective === "all" || effective.length))
  return { allowMcp, skills, effective }
}

// An automation's grant never exceeds its bot's: none stays none, and two
// manual selections keep only the exact server and tool names both allow.
export function intersectMcpAccess(automation: BotMcpAccess | null, bot: BotMcpAccess): BotMcpAccess | null {
  if (!automation) return null
  if (automation === "all") return bot
  if (bot === "all") return automation
  const allowed = new Map(bot.map(entry => [entry.serverId, new Set(entry.tools)]))
  return automation.flatMap(entry => {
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
