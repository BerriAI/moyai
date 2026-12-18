import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { FastifyReply, FastifyRequest } from "fastify"

// A stateless MCP transport handles exactly one request, including concurrent calls on the same turn.
export async function serveMcp(
  server: McpServer, request: FastifyRequest, reply: FastifyReply, onCloseError?: (error: unknown) => void,
) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  try {
    await server.connect(transport)
    reply.hijack()
    await transport.handleRequest(request.raw, reply.raw, request.body)
  } finally {
    await server.close().catch(onCloseError)
  }
}
