import { randomBytes } from "node:crypto"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { serveMcp } from "@moyai/shared/mcp-http"
import type { FastifyInstance, FastifyReply } from "fastify"

declare module "fastify" {
  interface FastifyContextConfig {
    /** The route checks a token of its own, which an agent holds, so a local runner does not ask for its key too. */
    ownToken?: boolean
  }
}

type CreateServer = (signal: AbortSignal, reply: FastifyReply, body: unknown) => McpServer | Promise<McpServer>

export function registerTurnMcp(app: FastifyInstance, path: string, bodyLimit?: number) {
  let current: { token: string; done: AbortController; signal: AbortSignal; create: CreateServer } | undefined
  app.post(path, { bodyLimit, config: { ownToken: true } }, async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) {
      return reply.code(403).send()
    }
    const turn = current
    const server = await turn.create(turn.signal, reply, request.body)
    if (turn.signal.aborted) return reply.code(403).send()
    return serveMcp(server, request, reply)
  })

  return {
    begin(abort: AbortSignal, create: CreateServer) {
      current?.done.abort()
      const address = app.server.address()
      if (!address || typeof address === "string" || abort.aborted) return
      const done = new AbortController()
      const signal = AbortSignal.any([abort, done.signal])
      const token = randomBytes(32).toString("hex")
      current = { token, done, signal, create }
      // A prepared Slack attachment can expire before a turn starts.
      signal.addEventListener("abort", () => {
        if (current?.signal === signal) current = undefined
      }, { once: true })
      return { url: `http://localhost:${address.port}${path}`, token }
    },
    end() {
      current?.done.abort()
    },
  }
}
