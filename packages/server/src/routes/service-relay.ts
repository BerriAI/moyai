import { pipeline, Readable } from "node:stream"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { createWebSocketStream, type WebSocket } from "ws"
import { z } from "zod"
import { botAllowsServices } from "../credentials/gateway.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import { actingFor, ConnectionRefused, type AgentSessions } from "../gateway/agent-sessions.js"
import type { DelegatedGatewayLogin } from "../gateway/login.js"
import type { Store } from "../db/store.js"
import type { RunAccess } from "./gateway-relay.js"

const servicesPath = "/api/internal/gateway/apis"
const approvalsPath = "/api/internal/gateway/approvals"
// The relay sets these for its own connections, and `authorization` for LiteLLM.
const ownHeaders = new Set([
  "authorization", "x-api-key", "host", "connection", "keep-alive", "content-length", "transfer-encoding", "te", "trailer",
  "upgrade", "proxy-authorization", "proxy-connection", "expect", "accept-encoding",
])
const bodyHeaders = new Set(["connection", "keep-alive", "content-length", "content-encoding", "transfer-encoding", "set-cookie"])
const databasePath = /^\/apis\/[a-z0-9_-]+\/connect$/
const CHECK_MS = 15_000
const Answer = z.object({ approvalId: z.string().min(1), requestId: z.string().min(1) })

/** Passes a run's API calls and database connections on to LiteLLM, which checks them and adds the key. */
export function registerServiceRelay(
  app: FastifyInstance, login: Pick<DelegatedGatewayLogin, "open" | "account">, store: Store, sessions: AgentSessions,
) {
  async function activeRun(request: FastifyRequest) {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1]
    const access = login.open<RunAccess>("run-services", token)
    const stored = access && await store.getRun(access.runId)
    if (!access || !stored?.sandboxId) return
    const grant = await activeCredentialGrant(store, {
      runId: stored.id, sessionId: stored.sessionId, userId: access.userId, writerEpoch: stored.writerEpoch,
      sandboxId: stored.sandboxId, expires: access.expires,
    })
    if (!grant || !await botAllowsServices(store, grant.run, grant.session)) return
    const { user } = await login.account(access.userId, access.runRevision ? undefined : access.revision, "task")
    return { run: grant.run, userId: access.userId, acting: actingFor(user) }
  }

  app.post(approvalsPath, async (request, reply) => {
    const active = await activeRun(request)
    if (!active) return reply.code(403).send({ error: "This run is no longer active." })
    const { approvalId, requestId } = Answer.parse(request.body)
    const approval = await store.getApproval(approvalId)
    const answered = approval?.runId === active.run.id && approval.input.requestId === requestId
      && (approval.status === "approved" || approval.status === "denied")
    if (!answered) return reply.code(409).send({ error: "Nobody has answered this request." })
    if (approval.decidedBy !== active.userId || !active.acting.email) {
      return reply.code(403).send({ error: "Only the person this run works for can answer this request." })
    }
    await sessions.decide(requestId, active.acting.email, approval.status === "approved")
    return reply.code(204).send()
  })

  void app.register(async scope => {
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser("*", (_request, payload, done) => done(null, payload))
    const passOn = async (request: FastifyRequest<{ Body?: Readable }>, reply: FastifyReply) => {
      reply.header("cache-control", "no-store")
      const active = await activeRun(request)
      if (!active) return reply.code(403).send({ error: "This run is no longer active." })
      const path = (request.raw.url ?? "").slice("/api/internal/gateway".length)
      const plain = new URL(path, "http://gateway")
      if (plain.pathname + plain.search !== path || !path.startsWith("/apis/")) {
        return reply.code(400).send({ error: "This path is not clear. Send it without dot segments or a fragment." })
      }
      const abort = new AbortController()
      reply.raw.once("close", () => abort.abort())
      const headers = Object.entries(request.headers)
        .flatMap(([name, value]) => ownHeaders.has(name) || value === undefined ? [] : [[name, String(value)] as [string, string]])
      const bodyless = request.method === "GET" || request.method === "HEAD" || !request.body
      const response = await sessions.request(active.run, active.acting, path, {
        method: request.method, headers: [...headers, ["accept-encoding", "identity"]], signal: abort.signal,
        ...(!bodyless && { body: Readable.toWeb(request.body!), duplex: "half" }),
      } as RequestInit)
      reply.code(response.status)
      response.headers.forEach((value, name) => { if (!bodyHeaders.has(name)) reply.header(name, value) })
      // The app shares this origin, so an API's page must never run here.
      reply.header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; sandbox")
      return response.body ? reply.send(Readable.fromWeb(response.body)) : reply.send()
    }
    const methods = scope.supportedMethods.filter(method => method !== "GET")
    scope.route<{ Body?: Readable }>({ method: methods, url: `${servicesPath}/*`, handler: passOn })

    // LiteLLM is asked before the connection is accepted, so the sandbox sees its refusal as an HTTP status.
    const opened = new WeakMap<FastifyRequest["raw"], WebSocket>()
    scope.route<{ Body?: Readable }>({
      method: "GET", url: `${servicesPath}/*`, handler: passOn,
      preValidation: async (request, reply) => {
        if (!request.ws) return
        const active = await activeRun(request)
        const path = (request.raw.url ?? "").slice("/api/internal/gateway".length)
        if (!active || !databasePath.test(path)) return reply.code(403).send({ error: "This run can't open this connection." })
        try {
          const remote = await sessions.connect(active.run, active.acting, path)
          opened.set(request.raw, remote)
          request.raw.socket.once("close", () => remote.terminate())
          if (request.raw.socket.destroyed) remote.terminate()
        } catch (error) {
          if (!(error instanceof ConnectionRefused)) throw error
          return reply.code(error.statusCode).header("x-litellm-error", error.code).send({ error: error.message })
        }
      },
      wsHandler: (socket, request) => carry(socket, opened.get(request.raw)!, async () => {
        const active = await activeRun(request)
        if (active) await sessions.keep(active.run, active.acting)
        return !!active
      }),
    })
  })
}

/** Passes both ways until either side leaves, or the run is over. */
function carry(sandbox: WebSocket, litellm: WebSocket, allowed: () => Promise<boolean>): void {
  const close = () => {
    clearInterval(checking)
    sandbox.terminate()
    litellm.terminate()
  }
  let answered = true
  sandbox.on("pong", () => { answered = true })
  const checking = setInterval(() => {
    if (!answered) return close()
    answered = false
    sandbox.ping()
    allowed().then(still => { if (!still) close() }, close)
  }, CHECK_MS)
  // Closing sends what is still on its way first, so the database hears that the client left.
  sandbox.once("close", () => {
    clearInterval(checking)
    litellm.close()
  })
  const [near, far] = [createWebSocketStream(sandbox), createWebSocketStream(litellm)]
  pipeline(near, far, near, error => { if (error) close() })
}
