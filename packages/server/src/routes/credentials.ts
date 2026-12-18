import { setTimeout as sleep } from "node:timers/promises"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { CredentialQuestion, CredentialTarget, type CredentialRequest, type CredentialView, type Session } from "@moyai/shared"
import { z } from "zod"
import { getRequestUser, type AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { unavailable } from "../gateway/credentials.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { supportsCredentials, type SessionCredentials } from "../runtime/credential-attachments.js"
import { validCredentialAccess } from "../runtime/delegation-access.js"
import { teamAlias } from "../team-aliases.js"

const value = z.string().min(1).max(16384).refine(text => !!text.trim() && !/[\0\r\n]/.test(text))
const id = z.string().uuid()
const answer = { request: id.optional(), resource: CredentialQuestion.shape.resource }
const attach = z.union([
  z.object({ skip: id }).strict(),
  z.object({ id, ...answer }).strict(),
  z.object({ name: z.string().trim().min(1).max(100), value, target: CredentialTarget, temporary: z.boolean().default(true),
    shared: z.enum(["team", "organization"]).nullable().default(null), ...answer }).strict(),
])

export function registerCredentialRoutes(app: FastifyInstance, config: AppConfig, store: Store,
  orchestrator: SessionOrchestrator, credentials: SessionCredentials) {
  const route = "/api/sessions/:id/credentials"

  function signedIn(request: FastifyRequest) {
    return getRequestUser(request, config) ?? unavailable(401)
  }

  async function owned(request: FastifyRequest, sessionId: string) {
    const user = signedIn(request)
    const session = await store.getSession(sessionId)
    if (!session || session.userId !== user.id || !supportsCredentials(session)) unavailable(404)
    return { user, session }
  }

  // A question belongs to the turn that asked it. Any newer turn in the session ends it, the owner's or an automatic one.
  async function pending(session: Session) {
    const { request, attached } = await credentials.read(session.id)
    const [latest] = request ? await store.listRuns(session.id) : []
    return { request: latest?.id === request?.run ? request : undefined, attached }
  }

  async function view(user: AuthUser, session?: Session): Promise<CredentialView> {
    const { teams, organizations, targets, credentials: items } = await credentials.gateway.list(user.id, session?.id)
    const state = session && await pending(session)
    return {
      targets, items, request: state?.request,
      attached: state?.attached.map(item => item.id).filter(attached => items.some(item => item.id === attached)) ?? [],
      team: user.teamId && teams.includes(user.teamId) ? await teamAlias(store, user.teamId) ?? user.teamId : null,
      organization: organizations.length > 0,
    }
  }

  // The agent ends its turn to wait for the owner. The next turn starts once that turn has closed, and only if it completed
  // and is still the session's latest, which the orchestrator checks as it queues the turn. After a stop, a failure, or any
  // newer turn, the owner continues with a message.
  async function resume(session: Session, request: CredentialRequest) {
    let asked = await store.getRun(request.run)
    while (asked && !asked.finishedAt) {
      await sleep(1000, undefined, { ref: false })
      asked = await store.getRun(request.run)
    }
    if (asked?.status !== "completed") return
    await orchestrator.startTurn({ sessionId: session.id, operationKey: `credential-${request.id}`, follows: asked.id, userId: session.userId,
      teamId: session.teamId, interactive: true,
      prompt: "The credential is attached. Continue the pending task using the approved service. Do not repeat completed operations." })
  }

  app.get("/api/credentials", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    return view(signedIn(request))
  })
  app.get<{ Params: { id: string }; Querystring: { pending?: string } }>(route, async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const { user, session } = await owned(request, request.params.id)
    if (request.query.pending !== "true") return view(user, session)
    const state = await pending(session)
    return { request: state.request, attachedCount: state.attached.length }
  })
  app.post<{ Params: { id: string } }>(route, async request => {
    const { user, session } = await owned(request, request.params.id)
    const parsed = attach.safeParse(request.body)
    if (!parsed.success) unavailable(400, "Check the credential name, value and destination.")
    const input = parsed.data
    if ("skip" in input) {
      await credentials.skip(session, input.skip)
      await store.appendEvent(session.id, null, "status", { message: "Credential request skipped." })
      return { ok: true }
    }
    if (input.request && (await pending(session)).request?.id !== input.request) unavailable(409, "This request has ended.")
    const { target, answered } = await credentials.attach(session, "id" in input ? input
      : { ...input, team: input.shared === "team" && user.teamId ? user.teamId : undefined, organization: input.shared === "organization" })
    await store.appendEvent(session.id, answered?.run ?? null, "status", { message: `Credential attached for ${target}.` })
    if (answered) void resume(session, answered).catch(() => console.warn("Could not continue after the credential was attached"))
    return { ok: true }
  })
  app.delete<{ Params: { id: string; credential?: string } }>(`${route}/:credential?`, async request => {
    const { session } = await owned(request, request.params.id)
    await credentials.detach(session, id.optional().parse(request.params.credential))
    return { ok: true }
  })
  app.route<{ Params: { credential: string } }>({ method: ["PATCH", "DELETE"], url: "/api/credentials/:credential",
    async handler(request) {
      const user = signedIn(request)
      const credential = id.parse(request.params.credential)
      const update = request.method === "PATCH" ? z.object({ value }).strict().safeParse(request.body) : undefined
      if (update && !update.success) unavailable(400, "Check the credential value.")
      if (update) await credentials.gateway.rotate(user.id, credential, update.data.value)
      else await credentials.gateway.remove(user.id, credential)
      return { ok: true }
    },
  })

  app.post<{ Params: { runId: string } }>("/api/internal/credentials/:runId", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const { runId } = request.params
    if (!validCredentialAccess(config, runId, request.headers.authorization)) unavailable(401)
    const run = await store.getRun(runId)
    const session = run && await store.getSession(run.sessionId)
    if (!run || !session || !supportsCredentials(session) || run.status !== "running" || !session.sandboxId ||
      run.sandboxId !== session.sandboxId || run.writerEpoch !== session.writerEpoch) unavailable()
    const input = CredentialQuestion.parse(request.body)
    const status = await credentials.request(session, runId, input)
    if (status === "pending") await store.appendEvent(session.id, runId, "status", { message: `Waiting for the owner to choose a credential for ${input.target}.` })
    return { status, placeholder: status === "ready" ? "moyai-placeholder" : undefined }
  })
}
