import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { CredentialAudience, CredentialQuestion, type CredentialView, type Run, type Session } from "@moyai/shared"
import { z } from "zod"
import type { AccountLogin } from "../auth/account-login.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { principal, scoped, services, signed, unavailable } from "../gateway/credentials.js"
import type { CredentialGateway } from "../gateway/credentials.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { attachCredential, resolveCredential, rulePath, sameDestination, SessionCredentials, supportsCredentials } from "../runtime/credential-attachments.js"
import { validCredentialAccess } from "../runtime/delegation-access.js"
import { teamAlias } from "../team-aliases.js"

const value = z.string().min(1).max(16384).refine(text => !!text.trim() && !/[\0\r\n]/.test(text))
const id = z.string().uuid()
const target = CredentialQuestion.omit({ reason: true })
const gatewayId = z.string().regex(/^[a-f0-9]{64}$/)
const attach = z.union([
  target.extend({ gatewayId, name: z.string().trim().min(1).max(100), value, scope: CredentialAudience.default("user"),
    temporary: z.boolean().default(true), request: id.optional() }).strict(),
  z.object({ id, request: id.optional(), resource: CredentialQuestion.shape.resource }).strict(),
  z.object({ skip: id }).strict(),
])
const activeGrant = z.object({ subject: z.string(), run: z.string(), binding: z.string(), installation: z.string(),
  timestamp: z.number().int(), nonce: z.string().regex(/^[a-f0-9]{32}$/) }).strict()

export function registerCredentialRoutes(app: FastifyInstance, config: AppConfig, store: Store,
  login: AccountLogin, sandboxes: SandboxProvider, orchestrator: SessionOrchestrator, settings: CredentialGateway) {
  app.get("/api/internal/credentials/public-key", async () => ({ publicKey: settings.publicKey }))
  const sessions = new SessionCredentials(store, settings, config.sessionSecret, sandboxes)
  const route = "/api/sessions/:id/credentials"
  const sweep = setInterval(() => void sessions.sweep(resume).catch(() => console.warn("Credential sweep failed")), 60_000)
  sweep.unref()
  const waiting = new Map<string, NodeJS.Timeout>()
  app.addHook("onClose", async () => {
    clearInterval(sweep)
    for (const timer of waiting.values()) clearTimeout(timer)
    waiting.clear()
  })

  async function resume(sessionId: string) {
    const state = await sessions.read(sessionId)
    const pending = state?.resume
    if (!state || !pending || state.ending || !state.attached.some(item => item.id === pending.credential)) return
    const session = await store.getSession(sessionId)
    const [run] = await store.listRuns(sessionId)
    // An owner can answer while the native harness is still closing its tool call.
    // Keep the durable sweep as a fallback across process restarts.
    if (run?.id === pending.run && !run.finishedAt && pending.deadline > Date.now()) {
      if (!waiting.has(sessionId)) {
        waiting.set(sessionId, setTimeout(() => {
          waiting.delete(sessionId)
          void resume(sessionId).catch(() => console.warn("Credential resume queued for retry"))
        }, 2000).unref())
      }
      return
    }
    if (session && supportsCredentials(session) && run?.id === pending.run && run.status === "completed" && pending.deadline > Date.now()) {
      const actor = await principal(store, settings, session.userId, sessionId)
      if (actor.user !== state.user || session.teamId !== actor.team) unavailable()
      const checked = await scoped(settings, { ...actor, credential: pending.credential }, { action: "check" }).catch(error => {
        if (error.statusCode !== 403) throw error
        return undefined
      })
      const latest = await sessions.read(sessionId)
      if (checked?.item?.version === pending.version && latest?.resume?.id === pending.id) {
        await orchestrator.startTurn({ sessionId, operationKey: `credential-${pending.id}`, userId: session.userId,
          teamId: actor.team, interactive: true, prompt: "The credential is attached. Continue the pending task using the approved service. Do not repeat completed operations." })
      }
    }
    await sessions.change(sessionId, state.user, async latest => {
      if (latest.resume?.id === pending.id) delete latest.resume
    })
  }

  async function activeRun(runId: string) {
    const run = await store.getRun(runId)
    const session = run && await store.getSession(run.sessionId)
    if (!run || !session || !supportsCredentials(session) || run.finishedAt || run.status !== "running" ||
      !session.sandboxId || run.sandboxId !== session.sandboxId || run.writerEpoch !== session.writerEpoch) unavailable()
    const actor = await principal(store, settings, session.userId, session.id, runId)
    if (session.teamId !== actor.team) unavailable()
    return { actor, run, session }
  }

  app.post("/api/internal/credentials/active", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const input = activeGrant.parse(request.body)
    const digest = createHash("sha256").update(JSON.stringify(request.body)).digest("hex")
    const { installation, signingKey } = await settings.connection()
    const expected = createHmac("sha256", signingKey).update(`active.${digest}`).digest()
    const supplied = Buffer.from(String(request.headers["x-scoped-signature"] ?? ""), "hex")
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected) ||
        input.installation !== installation || Math.abs(Date.now() / 1000 - input.timestamp) > 10) unavailable()
    const { actor, session } = await activeRun(input.run)
    const state = await sessions.read(session.id)
    if (!state || state.user !== actor.user || state.ending || input.subject !== session.sandboxId ||
        Date.now() - Math.max(state.lastActive, Date.parse(session.lastActiveAt)) >= 86_400_000) unavailable()
    if (input.binding.startsWith("tool-")) {
      const active = state.attached.find(item => item.use === "tool" && `tool-${item.id}` === input.binding)
      if (!active?.version) unavailable()
      return { user: actor.user, team: actor.team, organization: actor.organization, session: session.id,
        credential: active.id, version: active.version, target: active.target }
    }
    const grant = state.grants.find(item => item.run === input.run && item.binding === input.binding)
    const attachment = state?.attached.find(item => item.id === grant?.credential && item.use === "shell")
    if (!grant || !attachment || grant.epoch !== session.writerEpoch || grant.sandbox !== session.sandboxId ||
        grant.version !== attachment.version) unavailable()
    return { user: actor.user, team: actor.team, organization: actor.organization, session: session.id,
      credential: attachment.id, version: grant.version, target: attachment.target, resource: grant.resource }
  })

  async function owner(request: FastifyRequest, sessionId?: string) {
    const user = getRequestUser(request, config)
    if (!user) unavailable(401)
    if (sessionId) {
      const session = await store.getSession(sessionId)
      if (!session || session.userId !== user.id || session.teamId !== user.teamId || !supportsCredentials(session)) unavailable(404)
    }
    const actor = await principal(store, settings, user.id, sessionId)
    if (actor.team !== user.teamId) unavailable(403, "Your team changed. Please sign in again.")
    return actor
  }

  async function view(request: FastifyRequest, sessionId?: string): Promise<CredentialView> {
    const actor = await owner(request, sessionId)
    const state = sessionId ? await sessions.read(sessionId) : null
    const [{ items, gatewayId: source }, catalog] = await Promise.all([scoped(settings, actor, { action: "list" }), services(settings, actor)])
    if (!items || source !== catalog.gatewayId) unavailable(502)
    const eligible = new Set(items.map(item => item.id))
    const attached = state?.attached.map(item => item.id).filter(id => eligible.has(id)) ?? []
    const pending = state?.request
    return { gatewayId: catalog.gatewayId, targets: catalog.targets, items: items.filter(item => !item.temporary || attached.includes(item.id)), attached,
      request: pending && pending.deadline > Date.now() ? pending : undefined,
      team: await teamAlias(store, actor.team) ?? actor.team, organization: actor.organization, admin: actor.admin }
  }

  app.get("/api/credentials", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    return view(request)
  })
  app.get<{ Params: { id: string }; Querystring: { pending?: string } }>(route, async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const session = request.params.id
    if (request.query.pending === "true") {
      await owner(request, session)
      const state = await sessions.read(session)
      const pending = state?.request
      return { request: pending && pending.deadline > Date.now() ? pending : undefined, attachedCount: state?.attached.length ?? 0 }
    }
    return view(request, session)
  })
  app.post<{ Params: { id: string } }>(route, async request => {
    const session = request.params.id
    const actor = await owner(request, session)
    const parsed = attach.safeParse(request.body)
    if (!parsed.success) unavailable(400, "Check the credential name, value and destination.")
    const input = parsed.data
    const result = await sessions.change(session, actor.user, async (state, tx) => {
      const current = await tx.getSession(session)
      if (!current || !supportsCredentials(current) || state.ending) unavailable(409)
      const pending = state.request
      const decision = "skip" in input ? input.skip : input.request
      if (decision) {
        const [latest] = await tx.listRuns(session)
        if (!pending || pending.id !== decision || latest?.id !== pending.run || !["completed", "running", "waiting_approval"].includes(latest.status)) {
          unavailable(409, "This request has ended.")
        }
      }
      if ("skip" in input) {
        state.skipped = { target: pending!.target, use: pending!.use }
        delete state.request
        await tx.appendEvent(session, pending!.run, "status", { message: "Credential request skipped." })
        return { ok: true }
      }
      const saved = "id" in input ? (await scoped(settings, { ...actor, credential: input.id }, { action: "check" })).item : undefined
      if ("id" in input && (!saved || saved.temporary)) unavailable()
      const details = "id" in input ? saved! : input
      const target = (await services(settings, actor)).targets.find(item => item.id === details.target && item.use === details.use)
      if (!target || (decision && pending?.policy !== target.policy) || (saved && saved.policy !== target.policy)) unavailable(409)
      if (pending && !decision && sameDestination(pending, details)) unavailable(409, "Answer the pending request first.")
      const resource = decision ? pending?.resource : input.resource
      if (target.use === "shell") {
        if (!sandboxes.syncCredentials) unavailable(503)
        rulePath(target, resource)
      } else if (resource || details.env) unavailable(400)
      if (!("id" in input) && input.temporary && input.scope !== "user") unavailable(400)
      if (!("id" in input) && decision && pending?.env !== input.env) unavailable(409)
      if (decision && (!pending || !sameDestination(pending, details))) unavailable(409)
      const previous = state.attached.find(item => sameDestination(item, details))
      if (previous && !decision) {
        const existing = await scoped(settings, { ...actor, credential: previous.id }, { action: "list" })
        if (existing.items?.length) unavailable(409, "Remove the current credential for this destination first.")
      }
      const created = "id" in input ? saved! : await scoped(settings, actor, {
        action: "create", name: input.name, value: input.value, scope: input.scope,
        temporary: input.temporary, use: input.use, target: input.target, env: input.env,
      }, input.gatewayId)
      const credential = created.id
      if (!credential || !created.version || created.policy !== target.policy) unavailable(502)
      const locked = await tx.getSession(session, "update")
      if (!locked || !supportsCredentials(locked)) {
        if (!("id" in input)) {
          await scoped(settings, { ...actor, credential }, { action: input.temporary ? "remove" : "delete" })
        }
        unavailable(409, "This session has ended.")
      }
      const env = (decision && pending?.env) || details.env
      const alias = !!saved && !!env && env !== saved.env
      attachCredential(state, { id: credential, target: details.target, use: details.use, temporary: details.temporary,
        env, alias, policy: target.policy, version: created.version, resource })
      if (pending && decision) {
        state.resume = { id: pending.id, run: pending.run, credential, version: created.version, deadline: pending.deadline }
        delete state.request
      }
      await tx.appendEvent(session, pending?.run ?? null, "status", { message: `Credential attached for ${details.target}.` })
      return { id: credential }
    })
    if ("id" in result) await resume(session).catch(() => console.warn("Credential resume queued for retry"))
    return result
  })
  app.delete<{ Params: { id: string; credential?: string } }>(`${route}/:credential?`, async request => {
    const session = request.params.id
    const actor = await owner(request, session)
    await sessions.revoke(session, actor.user, { remove: id.optional().parse(request.params.credential) })
    return { ok: true }
  })
  app.route<{ Params: { credential: string } }>({ method: ["PATCH", "DELETE"], url: "/api/credentials/:credential",
    async handler(request) {
      const actor = await owner(request)
      const update = request.method === "PATCH" ? z.union([z.object({ gatewayId, value }).strict(), z.object({ paused: z.boolean() }).strict()]).safeParse(request.body) : null
      if (update && !update.success) unavailable(400, "Check the credential update.")
      const op = !update ? { action: "delete" }
        : "paused" in update.data ? { action: update.data.paused ? "pause" : "resume" }
          : { action: "rotate", value: update.data.value }
      await scoped(settings, { ...actor, credential: id.parse(request.params.credential) }, op,
        update && "gatewayId" in update.data ? update.data.gatewayId : undefined)
      return { ok: true }
    },
  })

  async function requestAccess(run: Run, session: Session, input: CredentialQuestion) {
    const actor = await principal(store, settings, session.userId, session.id, run.id)
    const { use, target } = input
    if (actor.team !== session.teamId) unavailable()
    const catalog = await services(settings, actor)
    const service = catalog.targets.find(item => item.id === target && item.use === use)
    if (!service || (input.operation && service.operation !== input.operation)) unavailable(403, "Unregistered operation")
    if (use === "shell") {
      if (!sandboxes.syncCredentials) unavailable(503)
      rulePath(service, input.resource)
    } else if (input.env || input.resource) unavailable(400)
    const result = await sessions.change(session.id, actor.user, async (state, tx) => {
      if (state.ending) unavailable()
      if (state.skipped && sameDestination(state.skipped, input)) return { status: "skipped" } as const
      if (state.request && state.request.run !== run.id) delete state.request
      if (state.request) {
        if (!sameDestination(state.request, input) || state.request.resource !== input.resource || state.request.env !== input.env) unavailable(409)
        return { status: "pending" } as const
      }
      const { items } = await scoped(settings, actor, { action: "list", use, target })
      if (!items) unavailable(502)
      const current = await tx.getSession(session.id, "update")
      if (!current || !supportsCredentials(current) || current.writerEpoch !== run.writerEpoch ||
        current.sandboxId !== run.sandboxId || (await tx.getRun(run.id))?.status !== "running") unavailable()
      const previous = state.attached.find(item => sameDestination(item, input))
      const selected = resolveCredential(state, input, items.filter(item => item.policy === service.policy))
      if (selected) {
        // The original turn may already have retried after an early approval.
        if (state.resume?.run === run.id && state.resume.credential === selected.id) delete state.resume
        if (!previous) {
          attachCredential(state, { ...selected, resource: input.resource })
          await tx.appendEvent(session.id, run.id, "status", { message: `Automatically attached a saved credential for ${target}.` })
        } else previous.resource = input.resource
        return { status: "ready", credential: selected.id, version: selected.version } as const
      }
      if (previous && !state.attached.includes(previous)) return { status: "denied" } as const
      state.request = { ...input, policy: service.policy, id: randomUUID(), run: run.id, deadline: Date.now() + 1_800_000 }
      await tx.appendEvent(session.id, run.id, "status", { message: `Waiting for private credential selection for ${target}.` })
      return { status: "pending" } as const
    })
    if (result.status === "ready" && use === "shell") await sessions.activate(session, run, { ...result, resource: input.resource }, catalog)
    return result
  }

  app.post<{ Params: { runId: string } }>("/api/internal/credentials/:runId", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const { runId } = request.params
    if (!validCredentialAccess(config, runId, request.headers.authorization)) unavailable(401)
    const input = CredentialQuestion.parse(request.body)
    const { run, session, actor } = await activeRun(runId)
    if ((await login.account(session.userId)).user.teamId !== actor.team) unavailable()
    const { status } = await requestAccess(run, session, input)
    return { status, placeholder: status === "ready" && input.env ? "moyai-placeholder" : undefined }
  })

  return async (runId: string, name: string, body: object) => {
    const { run, session, actor } = await activeRun(runId)
    // Gateways without scoped credential support still serve ordinary MCP calls.
    // LiteLLM independently rejects unsigned calls to scoped connectors.
    const catalog = await services(settings, actor).catch(() => undefined)
    const target = catalog?.targets.find(t => t.use === "tool" && t.tools.includes(name))
    if (!target) return
    if ((await login.account(session.userId)).user.teamId !== actor.team) unavailable()
    const result = await requestAccess(run, session, { use: "tool", target: target.id, reason: `Authorize ${name}` })
    if (result.status !== "ready" || !result.credential || !result.version) return { status: result.status }
    const init = signed(await settings.connection(), { ...actor, sandbox: session.sandboxId!, credential: result.credential, version: result.version }, "tool", body)
    return { status: result.status, assertion: new Headers(init.headers).get("x-scoped-assertion") }
  }
}
