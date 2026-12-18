import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import type { ServerResponse } from "node:http"
import { z } from "zod"
import {
  CreateSessionGoalInputSchema,
  CreateSessionInputSchema,
  GeneratedImageName,
  OpenSessionPullRequest,
  SendMessageInputSchema,
  SessionFeedbackInputSchema,
  SessionGoalActionInputSchema,
  SwitchHarnessInputSchema,
  isLiveGoalState,
  summarizeFeedback,
  type Run,
  type Session,
  type SessionEvent,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { botContext, goalContinuationPrefix, taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import type { Store } from "../db/store.js"
import type { SkillsHub } from "../gateway/skills.js"
import { isEventCursor, SessionBusy, type SessionOrchestrator } from "../runtime/lifecycle.js"
import { buildGoalInitialPrompt, GoalError } from "../runtime/goals.js"
import { getRequestUser, type Authenticator } from "../auth/auth.js"
import { captureSessionFeedback } from "../session-feedback.js"

// A web retry can replay a workspace run. Both responses must show only the
// authored text, keeping any additional execution context inside the runner.
function visibleRuns(runs: Run[], events: SessionEvent[]) {
  const authored = new Map(events.filter(e => e.kind === "user_message" && e.payload.source && !e.payload.steered)
    .map(e => [e.runId, String(e.payload.text)]))
  return runs.map(run => ({ ...run, prompt: authored.get(run.id) ?? run.prompt }))
}

const AUTO_TITLE_MAX_UNITS = 64

const SessionGitPatchQuery = z.object({
  path: z.string().min(1).max(512),
  file: z.string().min(1).max(1024),
  // The pre-rename path: pairs both sides so a staged rename diffs as edits, not a full addition.
  from: z.string().min(1).max(1024).optional(),
})
const SessionGitChangesQuery = z.object({ path: z.string().min(1).max(512) })
const WorkspaceListQuery = z.object({ dir: z.string().min(1).max(1024).default(".") })
const WorkspaceFileQuery = z.object({ file: z.string().min(1).max(1024) })

function autoTitle(prompt: string): string {
  const title = prompt.slice(0, AUTO_TITLE_MAX_UNITS)
  if (prompt.length <= AUTO_TITLE_MAX_UNITS) return title
  const last = title.charCodeAt(title.length - 1)
  const next = prompt.charCodeAt(AUTO_TITLE_MAX_UNITS)
  const splits = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return splits ? title.slice(0, -1) : title
}

export function registerSessionRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
  skills: SkillsHub,
  authenticate: Authenticator,
): void {
  const eventStreams = new Set<ServerResponse>()
  let draining = false
  app.addHook("preClose", async () => {
    draining = true
    for (const stream of eventStreams) stream.end()
  })
  // All operations on a session, including replay, switching and approvals, use its owner's grant.
  app.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url
    if (!path?.startsWith("/api/sessions/:id") && path !== "/api/approvals/:id/decide") return
    const { id } = request.params as { id: string }
    const sessionId = path === "/api/approvals/:id/decide" ? (await store.getApproval(id))?.sessionId : id
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const session = sessionId && await store.getSession(sessionId)
    if (!session || session.userId !== user.id) {
      return reply.status(404).send({ error: "Session not found" })
    }
    if (request.method === "DELETE" && (session.taskKey || session.isBotChat)) {
      const runs = await store.listRuns(session.id)
      if (runs.some(run => !run.finishedAt)) {
        return reply.status(409).send({ error: "Stop the active turn before deleting this session." })
      }
    }
    if (request.method === "DELETE" && session.goal && isLiveGoalState(session.goal.state)) {
      const query = request.query as { force?: string } | undefined
      if (query?.force !== "true") {
        return reply.status(409).send({ error: "Pause or cancel the active goal before deleting this session (or pass ?force=true)." })
      }
    }
  })

  const name = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]+$/)
  for (const method of ["POST", "PATCH"] as const) {
    app.route({
      method, url: method === "POST" ? "/api/session-folders" : "/api/session-folders/:id",
      async handler(request, reply) {
        const user = getRequestUser(request, config)
        if (!user) return reply.status(401).send({ error: "Not authenticated" })
        const input = z.object({ name }).strict().parse(request.body)
        const { id } = request.params as { id?: string }
        const folder = await store.saveFolder(user.id, input.name, id)
        if (!folder) return reply.code(409).send({ error: "Folder name already in use or folder no longer available." })
        return { folder }
      },
    })
  }

  app.delete("/api/session-folders/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    if (!await store.deleteFolder(user.id, id)) return reply.code(404).send({ error: "Folder not found" })
    return { ok: true }
  })

  app.patch("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = z.union([
      z.object({ title: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f]+$/) }).strict(),
      z.object({ folderId: z.string().uuid().nullable() }).strict(),
    ]).parse(request.body)
    if ("title" in input) {
      if (!await store.updateSession(id, { title: input.title, titleEdited: true })) {
        return reply.code(404).send({ error: "Session not found" })
      }
    } else if (!await store.moveSession(user.id, id, input.folderId)) {
      return reply.code(404).send({ error: "Session or folder not found" })
    }
    return { ok: true }
  })

  app.get("/api/sessions", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const [sessions, folders] = await Promise.all([store.listSessions(user.id, { sidebar: true }), store.listFolders(user.id)])
    return { folders, sessions: sessions.map(session => ({ ...session, sandboxEndpoint: null })) }
  })

  app.get("/api/sessions/stream", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "close",
      "x-accel-buffering": "no",
    })
    reply.raw.flushHeaders()
    if (draining) {
      reply.raw.end()
      return reply
    }
    eventStreams.add(reply.raw)
    const sendSse = (data: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`)
      }
    }

    let closed = false
    let unsubscribe = () => {}
    let heartbeat: NodeJS.Timeout | null = null
    const close = () => {
      if (closed) return
      closed = true
      eventStreams.delete(reply.raw)
      if (heartbeat) clearInterval(heartbeat)
      unsubscribe()
      if (!reply.raw.writableEnded) reply.raw.end()
    }

    const verifyViewer = async (): Promise<"valid" | "revoked" | "error"> => {
      try {
        const viewer = await authenticate(request)
        return viewer && viewer.id === user.id ? "valid" : "revoked"
      } catch {
        return "error"
      }
    }

    let pendingSessions: Session[] | null = null
    let flushing = false
    const flushSessions = async () => {
      if (flushing || closed) return
      flushing = true
      try {
        while (pendingSessions && !closed) {
          const next = pendingSessions
          pendingSessions = null
          const authState = await verifyViewer()
          if (authState === "revoked") {
            close()
            return
          }
          if (authState === "error") {
            if (!pendingSessions) pendingSessions = next
            return
          }
          if (closed || reply.raw.writableEnded) return
          sendSse({ sessions: next })
        }
      } finally {
        flushing = false
      }
    }

    unsubscribe = orchestrator.watchSessions(
      user.id,
      sessions => {
        if (closed) return
        pendingSessions = sessions
        void flushSessions()
      },
      () => { close() },
    )

    let heartbeatChecking = false
    heartbeat = setInterval(() => {
      if (closed || heartbeatChecking) return
      heartbeatChecking = true
      void verifyViewer().then(authState => {
        if (closed) return
        if (authState === "revoked") {
          close()
          return
        }
        if (!reply.raw.writableEnded) reply.raw.write(": ping\n\n")
        if (authState === "valid" && pendingSessions) void flushSessions()
      }).finally(() => {
        heartbeatChecking = false
      })
    }, 15_000)

    reply.raw.on("close", close)

    return reply
  })

  app.post("/api/sessions", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const input = CreateSessionInputSchema.parse(request.body ?? {})

    if (input.folderId != null && !(await store.listFolders(user.id)).some(folder => folder.id === input.folderId)) {
      return reply.code(404).send({ error: "Folder not found" })
    }
    if (input.operationKey?.startsWith(taskFollowupPrefix) || input.operationKey?.startsWith(wakePrefix) || input.operationKey?.startsWith(goalContinuationPrefix)) return reply.code(400).send({ error: "Reserved operation key." })
    if (input.botId && input.mentions?.length) return reply.code(400).send({ error: "Mentions require a chat session." })
    const selection = await skills.select(user.id, input.prompt ?? "", input.mentions)
    const session = await orchestrator.createSession({
      userId: user.id,
      teamId: user.teamId,
      title: input.title ?? (input.prompt === undefined ? undefined : autoTitle(input.prompt)),
      harnessId: input.harnessId,
      blueprintId: input.blueprintId,
      modelId: input.modelId,
      folderId: input.folderId,
      parentSessionId: input.parentSessionId,
      botId: input.botId,
    })

    const started = input.prompt?.trim()
      ? await orchestrator.startTurn({
          interactive: true,
          sessionId: session.id,
          prompt: input.prompt, userAuthored: true,
          ...selection,
          modelId: input.modelId,
          operationKey: input.operationKey,
          userId: user.id,
          teamId: user.teamId,
        })
      : null
    return reply.status(201).send({ session, run: started?.run ?? null, event: started?.event ?? null })
  })

  app.get("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const metadataOnly = (request.query as { metadataOnly?: string }).metadataOnly === "true"
    const [events, runs, approvals, context] = await Promise.all([
      metadataOnly ? [] : store.listEvents(id, 0),
      // The event snapshot may predate a just-queued run or be omitted entirely.
      store.listRuns(id, { unfinishedOnly: metadataOnly, authored: true }),
      store.listApprovals(id),
      botContext(store, session),
    ])
    return { session: { ...session, sandboxEndpoint: null, botPersonalTools: context?.personal }, events, approvals, runs }
  })

  app.get<{ Params: { id: string; name: string } }>("/api/sessions/:id/images/:name", async (request, reply) => {
    const { id, name } = request.params
    reply.header("cache-control", "private, no-store")
    if (!GeneratedImageName.safeParse(name).success || request.headers["sec-fetch-site"] === "cross-site") {
      return reply.code(404).send()
    }
    const bytes = await store.getImage(id, name)
    if (!bytes) return reply.code(404).send()
    return reply.type("image/" + name.split(".").at(-1))
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-disposition", `inline; filename="${name}"`)
      .send(bytes)
  })

  app.delete("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const deleted = await orchestrator.deleteSession(id)
    return reply.status(deleted ? 200 : 404).send({ ok: deleted })
  })

  app.get("/api/sessions/:id/git", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    return orchestrator.gitStatus(session)
  })

  app.get("/api/sessions/:id/git/patch", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const query = SessionGitPatchQuery.parse(request.query)
    const patch = await orchestrator.gitFilePatch(session, query.path, query.file, query.from)
    const name = query.file.split("/").at(-1)!.replace(/[^\w.-]/g, "_").slice(0, 64) || "file"
    return reply.type("text/x-patch")
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-disposition", `attachment; filename="${name}.patch"`)
      .send(patch)
  })

  app.get("/api/sessions/:id/git/changes", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const query = SessionGitChangesQuery.parse(request.query)
    reply.header("cache-control", "private, no-store")
    return orchestrator.gitChanges(session, query.path)
  })

  app.get("/api/sessions/:id/workspace/files", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const query = WorkspaceListQuery.parse(request.query)
    reply.header("cache-control", "private, no-store")
    return orchestrator.workspaceListing(session, query.dir)
  })

  app.get("/api/sessions/:id/workspace/file", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const query = WorkspaceFileQuery.parse(request.query)
    reply.header("cache-control", "private, no-store")
    return orchestrator.workspaceFile(session, query.file)
  })

  app.post("/api/sessions/:id/pull-requests", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const input = OpenSessionPullRequest.parse(request.body)
    return reply.status(201).send(await orchestrator.openPullRequest(session, input))
  })

  app.post("/api/sessions/:id/messages", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = SendMessageInputSchema.parse(request.body)
    if (input.operationKey?.startsWith(taskFollowupPrefix) || input.operationKey?.startsWith(wakePrefix) || input.operationKey?.startsWith(goalContinuationPrefix)) return reply.code(400).send({ error: "Reserved operation key." })
    const operationKey = input.operationKey ?? `op-${randomUUID()}`

    const selection = await skills.select(user.id, input.content, input.mentions)
    const steered = !input.mentions?.length && await orchestrator.steerWebTurn({
      sessionId: id, userId: user.id, teamId: user.teamId, operationKey, prompt: input.content, userAuthored: true,
      modelId: input.modelId,
    })
    if (steered) {
      if (steered.outcome === "injected") return reply.status(202).send({ run: steered.activeRun, steered: true })
      if (steered.outcome === "uncertain") return reply.status(202).send({ deduplicated: true })
    }

    const result = await orchestrator.startWebTurn({
      interactive: true,
      sessionId: id,
      prompt: input.content, userAuthored: true,
      ...selection,
      modelId: input.modelId,
      operationKey,
      userId: user.id,
      teamId: user.teamId,
    })
    if (!result) return reply.status(202).send({ deduplicated: true })
    if (result.deduplicated) {
      const [run] = visibleRuns([result.run], await store.listEvents(id))
      return reply.status(202).send({ run, deduplicated: true })
    }
    return reply.status(202).send({ run: result.run, deduplicated: result.deduplicated })
  })

  // The /flag command: freezes the session so far and files it for admin review.
  app.post("/api/sessions/:id/feedback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = SessionFeedbackInputSchema.parse(request.body)
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const feedback = await captureSessionFeedback(store, session, {
      expectations: input.expectations, reporter: user.email || user.id, surface: "web",
    })
    return reply.status(201).send({ feedback: summarizeFeedback(feedback) })
  })

  app.post("/api/sessions/:id/interrupt", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const ok = await orchestrator.interruptSession(id)
    return { ok }
  })

  app.post("/api/sessions/:id/send-now", async (request) => {
    const { id } = request.params as { id: string }
    const { activeRunId, queuedRunId } = z.object({
      activeRunId: z.string().min(1), queuedRunId: z.string().min(1),
    }).parse(request.body)
    const ok = await orchestrator.sendQueuedTurnNow(id, activeRunId, queuedRunId)
    return { ok }
  })

  app.post("/api/sessions/:id/checkpoint", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const result = await orchestrator.checkpointAndRelease(id)
    return { ok: true, ...result }
  })

  app.post("/api/sessions/:id/switch-harness", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = SwitchHarnessInputSchema.parse(request.body)
    const linked = await orchestrator.switchHarness({
      sessionId: id,
      harnessId: input.harnessId,
      modelId: input.modelId,
      blueprintId: input.blueprintId,
      userId: user.id,
    })
    return reply.status(201).send({ session: linked })
  })

  /**
   * Cursor-based SSE stream: replays persisted events after `afterSeq` (or Last-Event-ID)
   * then streams live events. Clients can disconnect and reconnect freely without losing
   * output or duplicating runs.
   */
  app.get("/api/sessions/:id/events", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const query = request.query as { afterSeq?: string }
    const cursors = [query.afterSeq, request.headers["last-event-id"]].map(value => value === undefined ? 0
      : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN)
    if (!cursors.every(isEventCursor)) {
      return reply.code(400).send({ error: "Event cursor must be a non-negative 32-bit integer" })
    }
    const afterSeq = Math.max(...cursors)

    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "close",
      "x-accel-buffering": "no",
    })

    reply.raw.flushHeaders()
    if (draining) {
      reply.raw.end()
      return reply
    }
    eventStreams.add(reply.raw)
    const sendSse = (seq: number, data: unknown) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`id: ${seq}\ndata: ${JSON.stringify(data)}\n\n`)
      }
    }

    const unsubscribe = orchestrator.watchEvents(id, afterSeq, evt => sendSse(evt.seq, evt), () => {
      reply.raw.end() // EventSource reconnects with its last committed cursor.
    })

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(": ping\n\n")
    }, 15_000)

    reply.raw.on("close", () => {
      eventStreams.delete(reply.raw)
      clearInterval(heartbeat)
      unsubscribe()
    })

    return reply
  })

  app.post("/api/sessions/:id/goal", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const parsed = CreateSessionGoalInputSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.status(400).send({ error: "Invalid goal input", details: parsed.error.flatten() })
    }
    try {
      const { startTurn, ...goalInput } = parsed.data
      const { session, goal } = await orchestrator.goals.setGoal(id, user.id, goalInput)
      let run: Run | null = null
      if (startTurn) {
        try {
          const started = await orchestrator.startWebTurn({
            sessionId: id,
            prompt: buildGoalInitialPrompt(goal),
            operationKey: `goal-start-${randomUUID()}`,
            userId: user.id,
            teamId: user.teamId,
            interactive: true,
            userAuthored: true,
          })
          run = started?.run ?? null
        } catch (error) {
          if (!(error instanceof SessionBusy)) throw error
        }
      }
      return { session: { ...session, sandboxEndpoint: null }, goal, run }
    } catch (error) {
      if (error instanceof GoalError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  app.patch("/api/sessions/:id/goal", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const parsed = SessionGoalActionInputSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.status(400).send({ error: "Invalid goal action", details: parsed.error.flatten() })
    }
    try {
      const { session, goal } = await orchestrator.goals.applyAction(id, user.id, parsed.data.action)
      return { session: { ...session, sandboxEndpoint: null }, goal }
    } catch (error) {
      if (error instanceof GoalError) return reply.status(error.statusCode).send({ error: error.message })
      throw error
    }
  })

  // Approvals
  app.get("/api/approvals", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const query = request.query as { sessionId?: string }
    const approvals = await store.listApprovals(query.sessionId)
    const owned = new Set((await store.listSessions(user.id)).map((session) => session.id))
    return { approvals: approvals.filter((approval) => owned.has(approval.sessionId)) }
  })

  app.post("/api/approvals/:id/decide", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as { approved: boolean; reason?: string }
    if (typeof body.approved !== "boolean") return reply.status(400).send({ error: "Expected a boolean approval decision" })
    const updated = await orchestrator.decideApproval(id, body.approved, user.id, body.reason)
    return { approval: updated }
  })
}
