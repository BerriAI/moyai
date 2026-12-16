import type { FastifyInstance, FastifyRequest } from "fastify"
import type { Session, SessionEvent } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import { SecretBox } from "../workspace/messages.js"

const PURPOSE = "session-control"
const ACTIVE_STATUSES = new Set<Session["status"]>(["allocating", "running", "waiting_approval"])

export interface SessionControlGrant {
  sessionId: string
  userId: string
  teamId: string | null
  expires: number
}

export function issueSessionControlToken(
  secret: string,
  session: Pick<Session, "id" | "userId" | "teamId">,
  ttlMs = 24 * 3_600_000,
): string {
  const box = new SecretBox(secret)
  return box.seal(PURPOSE, {
    sessionId: session.id,
    userId: session.userId,
    teamId: session.teamId,
    expires: Date.now() + ttlMs,
  } satisfies SessionControlGrant)
}

export function formatTranscriptJsonl(events: SessionEvent[]): string {
  const lines: string[] = []
  for (const ev of events) {
    if (ev.kind === "user_message") {
      lines.push(JSON.stringify({ role: "user", text: String(ev.payload.text ?? ""), time: ev.createdAt }))
    } else if (ev.kind === "assistant_message") {
      lines.push(JSON.stringify({ role: "assistant", text: String(ev.payload.text ?? ""), time: ev.createdAt }))
    } else if (ev.kind === "tool_call") {
      lines.push(
        JSON.stringify({
          role: "tool",
          name: String(ev.payload.name ?? "tool"),
          input: ev.payload.input ?? {},
          time: ev.createdAt,
        }),
      )
    } else if (ev.kind === "tool_result") {
      lines.push(
        JSON.stringify({
          role: "tool_result",
          callId: String(ev.payload.callId ?? ""),
          output: String(ev.payload.output ?? "").slice(0, 4000),
          isError: Boolean(ev.payload.isError),
          time: ev.createdAt,
        }),
      )
    } else if (ev.kind === "error") {
      lines.push(JSON.stringify({ role: "error", text: String(ev.payload.message ?? ""), time: ev.createdAt }))
    }
  }
  return lines.join("\n") + (lines.length ? "\n" : "")
}

export async function verifySessionControlRequest(
  request: FastifyRequest,
  config: AppConfig,
  store: Store,
): Promise<{ grant: SessionControlGrant; caller: Session } | null> {
  if ((config.authMode === "proxy" || config.authMode === "litellm") && config.sessionSecret === DEFAULT_SESSION_SECRET) {
    return null
  }
  const auth = request.headers.authorization
  if (!auth?.startsWith("Bearer ")) return null
  const box = new SecretBox(config.sessionSecret)
  const grant = box.open<SessionControlGrant>(PURPOSE, auth.slice(7))
  if (!grant || grant.expires <= Date.now()) return null
  const caller = await store.getSession(grant.sessionId)
  if (!caller || caller.userId !== grant.userId) return null
  return { grant, caller }
}

export function registerSessionControlRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
  gateway: LiteLLMGateway,
  sandboxes: SandboxProvider,
): void {
  const authenticate = (request: FastifyRequest) => verifySessionControlRequest(request, config, store)

  const listDescendants = async (rootId: string, userId: string): Promise<Session[]> => {
    const all = await store.listSessions(userId)
    const byParent = new Map<string, Session[]>()
    for (const s of all) {
      if (!s.parentSessionId) continue
      const list = byParent.get(s.parentSessionId) ?? []
      list.push(s)
      byParent.set(s.parentSessionId, list)
    }
    const out: Session[] = []
    const walk = (id: string) => {
      for (const child of byParent.get(id) ?? []) {
        out.push(child)
        walk(child.id)
      }
    }
    walk(rootId)
    return out
  }

  const depthOf = async (session: Session): Promise<number> => {
    let depth = 0
    let cur: Session | null = session
    const seen = new Set<string>([session.id])
    while (cur?.parentSessionId && depth < 32) {
      if (seen.has(cur.parentSessionId)) break
      seen.add(cur.parentSessionId)
      cur = await store.getSession(cur.parentSessionId)
      depth += 1
    }
    return depth
  }

  const findDescendant = async (caller: Session, targetId: string): Promise<Session | null> => {
    const descendants = await listDescendants(caller.id, caller.userId)
    return descendants.find((s) => s.id === targetId) ?? null
  }

  app.post("/api/internal/session-control/spawn", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { caller } = ctx
    const body = (request.body ?? {}) as { prompt?: string; title?: string; modelId?: string }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
    if (!prompt) return reply.status(400).send({ error: "A prompt is required." })

    if ((await depthOf(caller)) + 1 >= config.sessionMaxDepth) {
      return reply.status(400).send({ error: `Maximum session tree depth (${config.sessionMaxDepth}) reached.` })
    }

    const userSessions = await store.listSessions(caller.userId)
    const activeCount = userSessions.filter((s) => ACTIVE_STATUSES.has(s.status)).length
    if (activeCount >= config.sessionRunningLimit) {
      return reply.status(429).send({ error: `Running session limit (${config.sessionRunningLimit}) reached.` })
    }

    let modelId = caller.modelId
    if (typeof body.modelId === "string" && body.modelId.trim()) {
      const requested = body.modelId.trim()
      const allowed = await gateway.listModels(caller.userId)
      if (!allowed.some((m) => m.id === requested)) {
        return reply.status(400).send({
          error: `Model '${requested}' is not available to your LiteLLM account.`,
          models: allowed.map((m) => m.id),
        })
      }
      modelId = requested
    }

    const child = await orchestrator.createSession({
      userId: caller.userId,
      teamId: caller.teamId,
      title: body.title?.trim() || prompt.split("\n")[0]?.slice(0, 60) || "Child session",
      harnessId: caller.harnessId,
      blueprintId: caller.blueprintId,
      modelId,
      parentSessionId: caller.id,
      botId: caller.botId,
      createdBy: "agent",
    })
    const { run } = await orchestrator.startTurn({
      sessionId: child.id,
      prompt,
      modelId,
      userId: caller.userId,
      teamId: caller.teamId,
      interactive: false,
    })
    return reply.status(201).send({ session: child, run })
  })

  app.get("/api/internal/session-control/tree", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const sessions = await listDescendants(ctx.caller.id, ctx.caller.userId)
    return { rootId: ctx.caller.id, sessions }
  })

  app.post("/api/internal/session-control/sessions/:id/send", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { id } = request.params as { id: string }
    const target = await findDescendant(ctx.caller, id)
    if (!target) return reply.status(404).send({ error: "No such child session beneath this one." })
    const body = (request.body ?? {}) as { content?: string }
    const content = typeof body.content === "string" ? body.content.trim() : ""
    if (!content) return reply.status(400).send({ error: "Message content is required." })
    const result = await orchestrator.startTurn({
      sessionId: target.id,
      prompt: content,
      userId: ctx.caller.userId,
      teamId: ctx.caller.teamId,
      interactive: false,
    })
    return reply.status(202).send(result)
  })

  app.post("/api/internal/session-control/wait", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const body = (request.body ?? {}) as { sessionIds?: string[]; timeoutSeconds?: number }
    const timeoutMs = Math.min(Math.max(1, Number(body.timeoutSeconds) || 300), 600) * 1000
    const requestedIds = Array.isArray(body.sessionIds) && body.sessionIds.length > 0 ? new Set(body.sessionIds) : null
    const deadline = Date.now() + timeoutMs

    while (true) {
      const descendants = await listDescendants(ctx.caller.id, ctx.caller.userId)
      const watched = requestedIds ? descendants.filter((s) => requestedIds.has(s.id)) : descendants
      const stillBusy: Session[] = []
      for (const s of watched) {
        if (ACTIVE_STATUSES.has(s.status)) {
          stillBusy.push(s)
          continue
        }
        const runs = await store.listRuns(s.id)
        if (runs.some((r) => !r.finishedAt)) stillBusy.push(s)
      }
      if (stillBusy.length === 0 || Date.now() >= deadline) {
        return {
          timedOut: stillBusy.length > 0,
          sessions: watched.map((s) => ({ id: s.id, title: s.title, status: s.status })),
        }
      }
      await new Promise((r) => setTimeout(r, 300))
    }
  })

  app.get("/api/internal/session-control/sessions/:id/snapshot", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { id } = request.params as { id: string }
    const target = await findDescendant(ctx.caller, id)
    if (!target) return reply.status(404).send({ error: "No such child session beneath this one." })
    const events = await store.listEvents(target.id, 0)
    return {
      session: {
        id: target.id,
        title: target.title,
        status: target.status,
        harnessId: target.harnessId,
        modelId: target.modelId,
        takenAt: new Date().toISOString(),
      },
      transcript: formatTranscriptJsonl(events),
    }
  })

  app.post("/api/internal/session-control/parent-context", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { caller } = ctx
    if (!caller.parentSessionId || caller.createdBy === "agent") {
      return reply.status(400).send({ error: "Parent context is only available to developer-created child sessions." })
    }
    if (caller.parentContextRead) {
      return reply.status(409).send({ error: "Parent context was already read once in this session." })
    }
    const parent = await store.getSession(caller.parentSessionId)
    if (!parent || parent.userId !== caller.userId) {
      return reply.status(404).send({ error: "Parent session not found." })
    }
    await store.updateSession(caller.id, { parentContextRead: true })
    const events = await store.listEvents(parent.id, 0)
    return {
      session: {
        id: parent.id,
        title: parent.title,
        status: parent.status,
        harnessId: parent.harnessId,
        modelId: parent.modelId,
        takenAt: new Date().toISOString(),
      },
      transcript: formatTranscriptJsonl(events),
    }
  })

  app.post("/api/internal/session-control/sessions/:id/stop", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { id } = request.params as { id: string }
    const target = await findDescendant(ctx.caller, id)
    if (!target) return reply.status(404).send({ error: "No such child session beneath this one." })
    const interrupted = await orchestrator.interruptSession(target.id)
    const refreshed = await store.getSession(target.id)
    if (refreshed?.sandboxId && refreshed.sandboxEndpoint && !ACTIVE_STATUSES.has(refreshed.status)) {
      try {
        await orchestrator.checkpointAndRelease(refreshed.id)
      } catch (err) {
        return reply.status(409).send({
          ok: false,
          interrupted,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return { ok: true, interrupted }
  })

  app.delete("/api/internal/session-control/sessions/:id", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const { id } = request.params as { id: string }
    const target = await findDescendant(ctx.caller, id)
    if (!target) return reply.status(404).send({ error: "No such child session beneath this one." })
    const sub = await listDescendants(target.id, ctx.caller.userId)
    for (const item of [...sub.reverse(), target]) {
      if (item.sandboxId) await sandboxes.release(item.sandboxId, item.sandboxEndpoint ?? undefined, item.id).catch(() => {})
      await store.deleteSession(item.id)
    }
    return { ok: true, deleted: sub.length + 1 }
  })

  app.post("/api/internal/session-control/notify", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const body = (request.body ?? {}) as { text?: string }
    const text = typeof body.text === "string" ? body.text.trim() : ""
    if (!text) return reply.status(400).send({ error: "Notification text is required." })
    const result = await orchestrator.startTurn({
      sessionId: ctx.caller.id,
      prompt: `[moyai notify] ${text}`,
      userId: ctx.caller.userId,
      teamId: ctx.caller.teamId,
      interactive: false,
    })
    return reply.status(202).send(result)
  })

  app.post("/api/internal/session-control/keep-awake/check", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const userSessions = await store.listSessions(ctx.caller.userId)
    let heldAwake = 0
    for (const s of userSessions) {
      if (s.id === ctx.caller.id || !s.sandboxEndpoint) continue
      try {
        const act = await sandboxes.checkActivity(s.sandboxEndpoint)
        if ((act.keepAwakeJobs ?? 0) > 0) heldAwake += 1
      } catch {
        // ignore unreachable sandbox during probe
      }
    }
    if (heldAwake >= config.sessionKeepAwakeLimit) {
      return reply.status(429).send({
        error: `Keep-awake limit (${config.sessionKeepAwakeLimit} sessions) reached. Stop a watcher in another session first.`,
      })
    }
    return { ok: true, heldAwake, limit: config.sessionKeepAwakeLimit }
  })

  app.get("/api/internal/session-control/usage", async (request, reply) => {
    const ctx = await authenticate(request)
    if (!ctx) return reply.status(401).send({ error: "Invalid session control credential" })
    const runs = await store.listRuns(ctx.caller.id)
    return {
      sessionId: ctx.caller.id,
      modelId: ctx.caller.modelId,
      totalRuns: runs.length,
      completedRuns: runs.filter((r) => r.status === "completed").length,
      failedRuns: runs.filter((r) => r.status === "failed").length,
    }
  })
}
