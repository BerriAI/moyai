import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { toolUnavailableResult } from "./tool-errors.js"

function toolCalls(body: unknown) {
  const calls = new Map<string | number, string>()
  for (const message of Array.isArray(body) ? body : [body]) {
    if (!message || typeof message !== "object") continue
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: { name?: unknown } }
    if (method === "tools/call" && (typeof id === "string" || typeof id === "number") && typeof params?.name === "string") {
      calls.set(id, params.name)
    }
  }
  return calls
}

function availableToolNames(server: McpServer) {
  const { _registeredTools } = server as unknown as { _registeredTools?: Record<string, { enabled: boolean }> }
  return Object.entries(_registeredTools ?? {}).filter(([, tool]) => tool.enabled).map(([name]) => name)
}

// A stateless MCP transport handles exactly one request, including concurrent calls on the same turn.
export async function serveMcp(
  server: McpServer, request: FastifyRequest, reply: FastifyReply, onCloseError?: (error: unknown) => void,
) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  // The SDK answers a call to a tool this server did not register with the
  // same -32602 text as a schema rejection, as a failed result or, in older
  // versions, a JSON-RPC error. Each turn gets its own tool list, so tell the
  // model the tool is unavailable in this turn instead.
  const calls = toolCalls(request.body)
  const send = transport.send.bind(transport)
  transport.send = (message, options) => {
    if (!("id" in message) || message.id === undefined || "method" in message) return send(message, options)
    const name = calls.get(message.id)
    const result = "result" in message ? message.result as { isError?: boolean; content?: Array<{ text?: unknown }> } : undefined
    const text = "error" in message ? message.error.message : result?.isError ? result.content?.[0]?.text : undefined
    return send(name !== undefined && text === `MCP error -32602: Tool ${name} not found`
      ? { jsonrpc: "2.0", id: message.id, result: toolUnavailableResult(name, { availableTools: availableToolNames(server) }) }
      : message, options)
  }
  try {
    await server.connect(transport)
    reply.hijack()
    await transport.handleRequest(request.raw, reply.raw, request.body)
  } finally {
    await server.close().catch(onCloseError)
  }
}
