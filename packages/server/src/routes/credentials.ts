import { randomUUID } from "node:crypto"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { CredentialAudience, CredentialTarget, CredentialUse, type CredentialView } from "@moyai/shared"
import { z } from "zod"
import type { AccountLogin } from "../auth/account-login.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { callConnector, principal, scoped, unavailable } from "../gateway/credentials.js"
import type { GatewaySettings } from "../gateway/settings.js"
import { attachCredential, resolveCredential, sameDestination, SessionCredentials, supportsCredentials } from "../runtime/credential-attachments.js"
import { validCredentialAccess } from "../runtime/delegation-access.js"
import { teamAlias } from "../team-aliases.js"

const value = z.string().min(1).max(16384).refine(text => !!text.trim() && !/[\0\r\n]/.test(text))
const id = z.string().uuid()
const target = z.object({ use: CredentialUse, target: CredentialTarget })
const attach = z.union([
  target.extend({ name: z.string().trim().min(1).max(100), value, scope: CredentialAudience.default("user"),
    temporary: z.boolean().default(true), request: id.optional() }).strict(),
  z.object({ id, request: id.optional() }).strict(),
  z.object({ skip: id }).strict(),
])
const operation = z.discriminatedUnion("action", [
  target.extend({ action: z.literal("request"), reason: z.string().trim().min(1).max(300) }),
  target.extend({ action: z.literal("poll"), request: id }),
  target.extend({ action: z.literal("grant") }),
  target.extend({ action: z.literal("redeem"), grant: id }),
  target.extend({ action: z.literal("check"), credential: id }),
  target.extend({ action: z.literal("tool"), name: z.string().min(1).max(200), arguments: z.record(z.unknown()) }),
])

function validateTarget(input: z.infer<typeof target>) {
  if (input.use === "shell" && (!/^[A-Z_][A-Z0-9_]*$/.test(input.target) ||
      /^(PATH$|HOME$|SHELL$|ENV$|BASH_ENV$|IFS$|NODE_OPTIONS$|LD_|DYLD_|PYTHONPATH$)/.test(input.target))) {
    unavailable(400, "Choose an uppercase environment variable such as STAGING_API_TOKEN.")
  }
}

export function registerCredentialRoutes(app: FastifyInstance, config: AppConfig, store: Store,
  login: AccountLogin, gatewaySettings?: GatewaySettings) {
  const settings = config.credentials!
  const sessions = new SessionCredentials(store, settings, config.sessionSecret)
  const route = "/api/sessions/:id/credentials"
  const sweep = setInterval(() => void sessions.sweep().catch(() => console.warn("Credential sweep failed")), 60_000)
  sweep.unref()
  app.addHook("onClose", async () => clearInterval(sweep))

  async function owner(request: FastifyRequest, sessionId?: string) {
    const user = getRequestUser(request, config)
    if (!user) unavailable(401)
    if (sessionId) {
      const session = await store.getSession(sessionId)
      if (!session || session.userId !== user.id || !supportsCredentials(session)) unavailable(404)
    }
    const actor = await principal(store, settings, user.id, sessionId)
    if (actor.team !== user.teamId) unavailable(403, "Your team changed. Please sign in again.")
    return actor
  }

  async function view(request: FastifyRequest, sessionId?: string): Promise<CredentialView> {
    const actor = await owner(request, sessionId)
    const state = sessionId ? await sessions.read(sessionId) : null
    const { items = [] } = await scoped(settings, actor, { action: "list" })
    const eligible = new Set(items.map(item => item.id))
    const attached = state?.attached.map(item => item.id).filter(id => eligible.has(id)) ?? []
    const pending = state?.request
    return { items: items.filter(item => !item.temporary || attached.includes(item.id)), attached,
      request: pending && pending.deadline > Date.now() && (await store.getRun(pending.run))?.status === "running" ? pending : undefined,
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
    return sessions.change(session, actor.user, async (state, tx) => {
      const current = await tx.getSession(session)
      if (!current || !supportsCredentials(current) || state.ending) unavailable(409)
      const pending = state.request
      const decision = "skip" in input ? input.skip : input.request
      if (decision && (!pending || pending.id !== decision || (await tx.getRun(pending.run))?.status !== "running")) {
        unavailable(409, "This request has ended.")
      }
      if ("skip" in input) {
        delete state.request
        await tx.appendEvent(session, pending!.run, "status", { message: "Credential request skipped." })
        return { ok: true }
      }
      const saved = "id" in input ? (await scoped(settings, { ...actor, credential: input.id }, { action: "check" })).item : undefined
      if ("id" in input && (!saved || saved.temporary)) unavailable()
      const details = "id" in input ? saved! : input
      validateTarget(details)
      if (decision && (!pending || !sameDestination(pending, details))) unavailable(409)
      const previous = state.attached.find(item => sameDestination(item, details))
      if (previous) {
        const existing = await scoped(settings, { ...actor, credential: previous.id }, { action: "list" })
        if (existing.items?.length) unavailable(409, "Remove the current credential for this destination first.")
      }
      const credential = "id" in input ? input.id : (await scoped(settings, actor, {
        action: "create", name: input.name, value: input.value, scope: input.scope,
        temporary: input.temporary, use: input.use, target: input.target,
      })).id
      if (!credential) unavailable(502)
      const locked = await tx.getSession(session, "update")
      if (!locked || !supportsCredentials(locked)) {
        if (!("id" in input)) {
          await scoped(settings, { ...actor, credential }, { action: input.temporary ? "remove" : "delete" })
        }
        unavailable(409, "This session has ended.")
      }
      attachCredential(state, { id: credential, target: details.target, use: details.use, temporary: details.temporary })
      if (pending && sameDestination(pending, details)) delete state.request
      await tx.appendEvent(session, pending?.run ?? null, "status", { message: `Credential attached for ${details.target}.` })
      return { id: credential }
    })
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
      const op = request.method === "DELETE" ? { action: "delete" } : { action: "rotate", ...z.object({ value }).parse(request.body) }
      await scoped(settings, { ...actor, credential: id.parse(request.params.credential) }, op)
      return { ok: true }
    },
  })

  app.post<{ Params: { runId: string } }>("/api/internal/credentials/:runId", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    const { runId } = request.params
    if (!validCredentialAccess(config, runId, request.headers.authorization)) unavailable(401)
    const input = operation.parse(request.body)
    validateTarget(input)
    const run = await store.getRun(runId)
    const session = run && await store.getSession(run.sessionId)
    if (!run || !session || !supportsCredentials(session) || run.finishedAt || run.status !== "running" ||
      !session.sandboxId || run.sandboxId !== session.sandboxId || run.writerEpoch !== session.writerEpoch) unavailable()
    const actor = await principal(store, settings, session.userId, session.id, runId)
    const account = await login.account(session.userId)
    if (account.user.teamId !== actor.team || session.teamId !== actor.team) unavailable()
    const { use, target } = input
    if (input.action === "request") {
      return sessions.change(session.id, actor.user, async (state, tx) => {
        if (state.ending) unavailable()
        if (state.request?.run === runId && sameDestination(state.request, input)) {
          return { status: "waiting", request: state.request.id }
        }
        const { items } = await scoped(settings, actor, { action: "list", use, target })
        if (!items) unavailable(502)
        const current = await tx.getSession(session.id, "update")
        if (!current || !supportsCredentials(current) || current.writerEpoch !== run.writerEpoch ||
          current.sandboxId !== run.sandboxId || (await tx.getRun(runId))?.status !== "running") unavailable()
        const match = resolveCredential(state, input, items)
        if (match) {
          if (!state.attached.some(item => item.id === match.id)) {
            attachCredential(state, match)
            await tx.appendEvent(session.id, runId, "status", { message: `Automatically attached a saved credential for ${target}.` })
          }
          return { status: "attached" }
        }
        if (state.request?.run === runId) unavailable(409, "Another credential is pending.")
        state.request = { id: randomUUID(), run: runId, use, target, reason: input.reason, deadline: Date.now() + 300_000 }
        return { status: "waiting", request: state.request.id }
      })
    }
    const state = await sessions.read(session.id)
    const item = state?.attached.find(item => sameDestination(item, input))
    if (input.action === "poll") {
      if (state?.request?.id === input.request && state.request.deadline > Date.now()) return { status: "waiting" }
      return { status: item ? "attached" : "skipped" }
    }
    if (!item || !state || Date.now() - Math.max(state.lastActive, Date.parse(session.lastActiveAt)) >= 86_400_000) unavailable()
    const credentialId = item.id
    const context = { ...actor, credential: credentialId }
    if (input.action === "tool" && use === "tool") {
      return callConnector(config, login, gatewaySettings, session.userId, context,
        { server_id: target, name: input.name, arguments: input.arguments })
    }
    if (input.action === "check") {
      if (credentialId !== input.credential) unavailable()
      await scoped(settings, context, { action: "check", use, target })
      return { status: "attached" }
    }
    if (use !== "shell") unavailable()
    if (input.action === "grant") {
      return sessions.change(session.id, actor.user, async current => {
        if (!current.attached.some(entry => entry.id === credentialId) || current.grants.length >= 16) unavailable()
        const grant = randomUUID()
        current.grants.push({ id: grant, run: runId, credential: credentialId, expires: Date.now() + 15_000 })
        return { grant, credential: credentialId }
      })
    }
    if (input.action !== "redeem") unavailable()
    await sessions.change(session.id, actor.user, async current => {
      const index = current.grants.findIndex(grant => grant.id === input.grant && grant.run === runId && grant.credential === credentialId)
      if (index < 0 || !current.attached.some(entry => entry.id === credentialId)) unavailable()
      current.grants.splice(index, 1)
    })
    const { value } = await scoped(settings, context, { action: "shell", use, target })
    const [latest, active] = await Promise.all([sessions.read(session.id), store.getRun(runId)])
    if (!value || active?.status !== "running" || active.finishedAt || !latest?.attached.some(entry => entry.id === credentialId)) unavailable()
    return { value }
  })
}
