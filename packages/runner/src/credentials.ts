import { randomBytes } from "node:crypto"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CredentialQuestion, type RunnerTurnRequest } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { configuredServer } from "./relay.js"

type Access = NonNullable<RunnerTurnRequest["credentialAccess"]>
const responseSchema = z.object({
  status: z.enum(["ready", "pending", "denied", "skipped", "unavailable"]),
  placeholder: z.literal("moyai-placeholder").optional(),
})

function tools(access: Access, endpoint: URL, signal: AbortSignal) {
  const server = new McpServer({ name: "credentials", version: "1.0.0" })
  const services = access.services?.map(service => {
    const operation = service.use === "tool" ? service.tools.join(", ") : `${service.method} https://${service.host}${service.path}`
    return `${service.id} (${service.use}, operation ${service.operation}) ${operation}`
  })
  server.registerTool("request_credential", {
    description: "Request access to one registered service. Automatically reuse a single authorized match. If pending, finish this turn and wait for the owner's private decision. Use native commands only when ready. " +
      "Supply resource only for a route containing {id}, as a numeric ID. Omit operation unless you use the exact registered name. " +
      (services?.length ? `Registered services\n${services.join("\n")}` : ""),
    inputSchema: CredentialQuestion,
  }, async (input, extra) => {
    try {
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, extra.signal, AbortSignal.timeout(20_000)]),
        headers: { "content-type": "application/json", authorization: `Bearer ${access.token}` }, body: JSON.stringify(input),
      })
      const data = response.ok ? responseSchema.parse(await response.json())
        : { status: response.status === 403 ? "denied" : "unavailable" }
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] }
    } catch {
      return { isError: true, content: [{ type: "text" as const, text: "Credential service unavailable. Retry later." }] }
    }
  })
  return server
}

export function registerCredentials(app: FastifyInstance, server = configuredServer()) {
  let current: { token: string; controller: AbortController; signal: AbortSignal; server: () => McpServer } | undefined
  app.post("/credentials/mcp", async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) return reply.code(403).send()
    const server = current.server()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try { await transport.handleRequest(request.raw, reply.raw, request.body) }
    finally { await server.close() }
  })
  return {
    begin(access: Access | undefined, runId: string, abort: AbortSignal) {
      current?.controller.abort()
      current = undefined
      const address = app.server.address()
      if (!access || !server || !address || typeof address === "string") return
      if (!/^run-[a-f0-9-]{36}$/.test(runId)) return
      const endpoint = new URL(server)
      endpoint.pathname = `/api/internal/credentials/${runId}`
      const controller = new AbortController()
      const signal = AbortSignal.any([abort, controller.signal])
      const token = randomBytes(32).toString("hex")
      current = { token, controller, signal, server: () => tools(access, endpoint, signal) }
      return { url: `http://localhost:${address.port}/credentials/mcp`, token }
    },
    end() {
      current?.controller.abort()
      current = undefined
    },
  }
}
