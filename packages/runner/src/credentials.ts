import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CredentialQuestion, type RunnerTurnRequest } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { configuredServer } from "./relay.js"
import { registerTurnMcp } from "./turn-mcp.js"

type Access = NonNullable<RunnerTurnRequest["credentialAccess"]>
const responseSchema = z.object({
  status: z.enum(["ready", "pending", "denied", "skipped", "unavailable"]),
  placeholder: z.literal("moyai-placeholder").optional(),
})

function tools(access: Access, endpoint: URL, signal: AbortSignal) {
  const server = new McpServer({ name: "credentials", version: "1.0.0" })
  const services = access.services.map(service => `${service.id}: ${service.method} https://${service.host}${service.path}`)
  server.registerTool("request_credential", {
    description: "Request access to one registered service. If pending, finish this turn and wait for the owner's private decision. When ready, send the request with normal native commands: " +
      "authentication is added on the way out, so pass the returned placeholder wherever a client requires a key. " +
      `Supply resource only for a route containing {id}, as a numeric ID. Registered services\n${services.join("\n")}`,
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
  const mcp = registerTurnMcp(app, "/credentials/mcp")
  return {
    begin(access: Access | undefined, runId: string, abort: AbortSignal) {
      if (!access || !server || !/^run-[a-f0-9-]{36}$/.test(runId)) return
      const endpoint = new URL(server)
      endpoint.pathname = `/api/internal/credentials/${runId}`
      return mcp.begin(abort, signal => tools(access, endpoint, signal))
    },
    end: mcp.end,
  }
}
