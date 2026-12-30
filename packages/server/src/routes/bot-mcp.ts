import { JSONRPCRequestSchema, JSONRPCResponseSchema, ToolSchema, type Request, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GATEWAY_REQUEST_BYTES, type BotMcpAccess } from "@moyai/shared"
import { EventSourceParserStream } from "eventsource-parser/stream"

// Agents already have session tools bound to their own turn's access. Moyai's external
// server, registered on the gateway as `moyai`, would act with all of its owner's.
export const isManagementTool = (name: unknown) => typeof name === "string" && name.startsWith("moyai-")

const MANAGEMENT_SERVER = "moyai"

/** Decodes what it can, as lenient servers do: one invalid escape must not leave the rest of the text encoded. */
function decoded(value: string) {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run) } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)))
    }
  })
}

/** A URL the way a client reads it: tabs and newlines dropped, control characters and spaces trimmed. */
const cleaned = (url: string) => url.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
/** Parsed when it has a scheme and a host, in any spelling a client accepts, such as `https:host/path`. */
function absolute(url: string): URL | null {
  const text = cleaned(url)
  return /^[a-z][a-z0-9+.-]*:/i.test(text) && URL.canParse(text) && new URL(text).hostname ? new URL(text) : null
}

/** The gateway server names a URL selects: `.../mcp/a,b/...` or `litellm_proxy/mcp/a`, and `.../<name>/mcp`. */
function selectedServers(url: string, root: string[] = []) {
  // The query is cut before decoding, and a decoded `?` or `#` is put back, so neither can hide what follows it.
  const raw = absolute(url)?.pathname ?? cleaned(url).replace(/\\/g, "/").split(/[?#]/, 1)[0]
  const literal = decoded(raw).replace(/\\/g, "/").replace(/[?#]/g, encodeURIComponent)
  // Dot segments are resolved the way the receiving server would, so `/mcp/x/../moyai` is read as `/mcp/moyai`.
  // The host is fixed first, so a doubled leading slash cannot turn the first segment into a host.
  const path = decoded(new URL(`http://path.invalid/${literal}`).pathname)
  // `litellm_proxy` stands for the gateway itself, so it is the front of a path, not a server.
  const segments = path.split("/").map(segment => segment.trim()).filter(Boolean).filter((segment, at) => !(at === 0 && segment.toLowerCase() === "litellm_proxy"))
  // The gateway's own base path, such as `/litellm/v1`, is not a server either.
  const shared = root.findIndex((part, at) => part !== segments[at])
  segments.splice(0, shared < 0 ? root.length : shared)
  const named = segments.flatMap((segment, at) => segment.toLowerCase() !== "mcp" ? []
    : [segments[at + 1], at === segments.length - 1 ? segments[at - 1] : undefined])
  return named.flatMap(name => name?.split(",").map(item => item.trim().toLowerCase()).filter(Boolean) ?? [])
}

function declarations(body: unknown): Record<string, unknown>[] {
  if (!body || typeof body !== "object") return []
  const listed = (key: string) => key in body && Array.isArray(Reflect.get(body, key)) ? Reflect.get(body, key) as unknown[] : []
  return [...listed("mcp_servers"), ...listed("tools").filter(tool => !!tool && typeof tool === "object" && "type" in tool
    && (tool.type === "mcp" || tool.type === "mcp_toolset"))].filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
}

const words = (value: unknown) => typeof value === "string" ? decoded(value).split(",").map(item => item.trim().toLowerCase()) : []

/**
 * Whether an inline MCP declaration points LiteLLM at Moyai's external server: by its gateway path, label or
 * name, by a server-selection header, or by asking for one of its tools. LiteLLM would run those tools itself,
 * so `isManagementTool` never sees the calls.
 */
export function namesManagementServer(body: unknown) {
  return declarations(body).some(entry => {
    const headers = Reflect.get(entry, "headers")
    const selected = headers && typeof headers === "object"
      ? Object.entries(headers).filter(([name]) => name.toLowerCase() === "x-mcp-servers").flatMap(([, value]) => words(value)) : []
    const allowed = ["allowed_tools", "tools"].flatMap(key => { const list = Reflect.get(entry, key); return Array.isArray(list) ? list : [] })
    return ["server_url", "url"].some(key => { const value = Reflect.get(entry, key); return typeof value === "string" && selectedServers(value).includes(MANAGEMENT_SERVER) })
      || ["server_label", "name", "mcp_server_name"].some(key => words(Reflect.get(entry, key)).includes(MANAGEMENT_SERVER))
      || selected.includes(MANAGEMENT_SERVER)
      || allowed.some(tool => isManagementTool(typeof tool === "string" ? tool : tool && typeof tool === "object" ? Reflect.get(tool, "name") : undefined))
  })
}

/** An inline declaration that does not pick servers, so it covers every server the gateway offers, Moyai's included. */
export function declaresEveryServer(body: unknown, gatewayBaseUrl?: string) {
  return declarations(body).some(entry => {
    const urls = ["server_url", "url"].map(key => Reflect.get(entry, key)).filter((value): value is string => typeof value === "string")
    if (!urls.length) return !["mcp_server_name", "server_label", "name"].some(key => words(Reflect.get(entry, key)).length)
    const headers = Reflect.get(entry, "headers")
    // The gateway serves only the servers this header lists, so the declaration no longer covers all of them.
    if (headers && typeof headers === "object" && Object.entries(headers)
      .some(([name, value]) => name.toLowerCase() === "x-mcp-servers" && words(value).some(Boolean))) return false
    // Only a declaration that reaches the gateway can run Moyai's server; any other URL is an external server.
    const root = (gatewayBaseUrl && absolute(gatewayBaseUrl)?.pathname.split("/").filter(Boolean)) || []
    return urls.some(url => targetsGateway(url, gatewayBaseUrl) && selectedServers(url, root).length === 0)
  })
}

function targetsGateway(url: string, gatewayBaseUrl?: string) {
  if (/^litellm_proxy(?=[/\\?#]|$)/i.test(cleaned(url))) return true
  const [target, gateway] = [absolute(url), gatewayBaseUrl ? absolute(gatewayBaseUrl) : null]
  const host = (value: URL) => value.hostname.toLowerCase().replace(/\.+$/, "")
  return !!target && !!gateway && host(target) === host(gateway)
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
