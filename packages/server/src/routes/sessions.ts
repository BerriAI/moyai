import { createHash, randomUUID } from "node:crypto"
import { trace } from "@opentelemetry/api"
import type { FastifyInstance } from "fastify"
import type { ServerResponse } from "node:http"
import { z } from "zod"
import {
  CreateSessionInputSchema,
  GeneratedImageName,
  MediaCheerInputSchema,
  SharedMediaName,
  ManualBoardStageSchema,
  PermissionModeSchema,
  OpenSessionPullRequest,
  PullRequestActionSchema,
  PullRequestRefSchema,
  ReasoningEffortSchema,
  readableTitle,
  hasVisibleText,
  SendMessageInputSchema,
  SessionFeedbackInputSchema,
  SwitchHarnessInputSchema,
  type MediaCheer,
  type MediaCheers,
  type PullRequestRef,
  type Run,
  type Session,
  type SessionEvent,
  type SessionGoal,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { imageType } from "../image-type.js"
import { proxyMedia } from "./media-proxy.js"
import { LIVE_GOAL_STATES, type Goal } from "../runtime/goals.js"
import { mcpCreatePrefix, taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import { nextCheckIn } from "../runtime/session-wakes.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import type { Store } from "../db/store.js"
import { canUseBot } from "../runtime/bot-access.js"
import type { SkillsHub } from "../gateway/skills.js"
import type { SlackWorkspace } from "../slack/workspace.js"
import type { AgentChatRegistry } from "../agentchat/registry.js"
import { isEventCursor, PARTICIPATED_LIMIT, type SessionOrchestrator } from "../runtime/lifecycle.js"
import { WORKSPACE_MEDIA_TYPES } from "@moyai/shared"
import { actingUser, getRequestUser, type Authenticator, type AuthUser } from "../auth/auth.js"
import { findDirectoryUser } from "../auth/accounts.js"
import { PostHogFeedback } from "../posthog-feedback.js"
import { pullRequestApprovalId } from "../credentials/github.js"
import { GitHubAccessError } from "../github.js"
import { readYoloAllowed, YoloDisabledError } from "../harness-policy.js"
import { recordRunTiming } from "../telemetry.js"
import { keepTalkTurns } from "./talk.js"
import { goalStore } from "../plugins/goals/store.js"
import { cheerStore } from "../db/cheers.js"
import { botStore } from "../plugins/bots/store.js"
import { sessionThumbnail } from "./session-thumbnail.js"

// A web retry can replay a workspace run. Both responses must show only the
// authored text, keeping any additional execution context inside the runner.
function visibleRuns(runs: Run[], events: SessionEvent[]) {
  const authored = new Map(events.filter(e => e.kind === "user_message" && e.payload.source && !e.payload.steered)
    .map(e => [e.runId, String(e.payload.text)]))
  return runs.map(run => ({ ...run, prompt: authored.get(run.id) ?? run.prompt }))
}

function goalSummary(goal: Goal | null): SessionGoal | null {
  if (!goal || goal.state === "cancelled") return null
  return {
    objective: goal.objective, criteria: goal.criteria, state: goal.state, note: goal.note,
    ticks: goal.ticks, maxTicks: goal.maxTicks, expiresAt: goal.expiresAt, updatedAt: goal.updatedAt,
  }
}

const SessionGitPatchQuery = z.object({
  path: z.string().min(1).max(512),
  file: z.string().min(1).max(1024),
  // The pre-rename path: pairs both sides so a staged rename diffs as edits, not a full addition.
  from: z.string().min(1).max(1024).optional(),
})
const unpersonalizedMentions = "This chat is unpersonalized, so skills and connectors are off. Start a personalized chat to use them."
const SessionGitChangesQuery = z.object({ path: z.string().min(1).max(512) })
// A comment keeps the connection open but a browser never shows it to the page. A client that asks with
// ?ping=1 gets an event it can see, so it can tell a dead connection from a quiet one.
const heartbeatFrame = (request: { query: unknown }) =>
  (request.query as { ping?: string }).ping === "1" ? "event: ping\ndata: {}\n\n" : ": ping\n\n"
// Past this many changed rows the list stream tells its client to load the whole list.
const MAX_SIGNALLED_ROWS = 20
const WorkspaceListQuery = z.object({ dir: z.string().min(1).max(1024).default(".") })
const WorkspaceFileQuery = z.object({ file: z.string().min(1).max(1024) })

// How many events one request for part of a conversation may ask for, and how many a page of history holds by default.
const MAX_EVENT_PAGE = 2000
const HISTORY_PAGE = 500
/** Query values arrive as text. Only plain digits from 1 to `max` count, so "1e3" or a repeated parameter is refused with null, not guessed at. */
function eventCount(value: string, max: number) {
  const count = /^\d{1,10}$/.test(value) ? Number(value) : 0
  return count >= 1 && count <= max ? count : null
}

// What a participant can do with someone else's session. Everything else stays with its owner.
const participantRoutes = new Set([
  "GET /api/sessions/:id",
  "GET /api/sessions/:id/events",
  "GET /api/sessions/:id/history",
  "GET /api/sessions/:id/images/:name",
  "GET /api/sessions/:id/media/:name",
  "GET /api/sessions/:id/uploads/:fileId",
  "GET /api/sessions/:id/artifacts/:artifactId",
  "GET /api/sessions/:id/git",
  "GET /api/sessions/:id/git/patch",
  "GET /api/sessions/:id/git/changes",
  "GET /api/sessions/:id/workspace/files",
  "GET /api/sessions/:id/workspace/file",
  "GET /api/sessions/:id/workspace/image",
  "GET /api/sessions/:id/workspace/media",
  // Only their own pin; the handler refuses every other change.
  "PATCH /api/sessions/:id",
  "POST /api/sessions/:id/messages",
  "POST /api/sessions/:id/feedback",
])

export function registerSessionRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
  skills: SkillsHub,
  authenticate: Authenticator,
  chats?: Pick<AgentChatRegistry, "webMessage">,
  slack?: SlackWorkspace,
  postHog = new PostHogFeedback(config, store),
): void {
  const eventStreams = new Set<ServerResponse>()

  // Goals still in flight ride the session list and its live stream so the
  // sidebar can show them; finished goals stay on the session page only.
  async function attachGoals(sessions: Session[]): Promise<Session[]> {
    const goals = await goalStore(store).listGoals(LIVE_GOAL_STATES)
    if (!goals.length) return sessions
    const bySession = new Map(goals.map(goal => [goal.sessionId, goal]))
    return sessions.map(session => {
      const goal = bySession.get(session.id)
      return goal ? { ...session, goal: goalSummary(goal) } : session
    })
  }
  // A quiet session with a timer says when it will pick its work back up.
  // A list without check-ins is still worth sending.
  async function attachCheckIns(user: Pick<AuthUser, "id">, sessions: Session[]): Promise<Session[]> {
    const wakes = await Promise.resolve().then(() => store.sessionWakes({ userId: user.id })).catch(() => [])
    if (!wakes.length) return sessions
    return sessions.map(session => {
      const checkInAt = session.userId === user.id && nextCheckIn(wakes.filter(wake => wake.sessionId === session.id))
      return checkInAt ? { ...session, checkInAt } : session
    })
  }
  // A working child says whether its parent is waiting on it: only a turn whose result wakes the parent counts.
  // Only children that can report are looked up, all of them in one query: a sidebar with many working
  // children is rebuilt on every change. A list without this is still worth sending.
  async function attachReports(sessions: Session[]): Promise<Session[]> {
    const working = sessions.filter(session => session.parentSessionId
      && ["running", "allocating", "checkpointing"].includes(session.status) && !(session.botId && !session.taskKey))
    if (!working.length) return sessions
    const waking = new Set(await Promise.resolve().then(() => store.sessionsWakingParent(working.map(session => session.id))).catch(() => []))
    return sessions.map(session => waking.has(session.id) ? { ...session, wakesParent: true } : session)
  }
  // Name the owner, and leave out how they organize their own sidebar.
  async function sharedFields(session: Session): Promise<Partial<Session>> {
    const owner = await findDirectoryUser(store, session.userId)
    return { sharedBy: owner?.name || owner?.email || "a teammate",
      folderId: null, boardStage: null, needsYou: null, nextSteps: null, activity: null, proof: null, backlogDraft: null }
  }
  // Sessions this person joined from Slack or by link. A failed check leaves out the shared ones, never their own.
  async function sharedSessions(user: AuthUser): Promise<{ sessions: Session[]; pending: string[] }> {
    if (!slack) return { sessions: [], pending: [] }
    try {
      const { sessions: joined, pending } = await slack.participating(user, await store.participatedSessions(user.id, PARTICIPATED_LIMIT))
      const owners = new Map<string, ReturnType<typeof sharedFields>>()
      return { pending, sessions: await Promise.all(joined.map(async session => {
        if (!owners.has(session.userId)) owners.set(session.userId, sharedFields(session))
        return { ...session, ...await owners.get(session.userId) }
      })) }
    } catch (error) {
      console.warn("Shared sessions are missing from a session list", error)
      return { sessions: [], pending: [] }
    }
  }
  let draining = false
  app.addHook("preClose", async () => {
    draining = true
    for (const stream of eventStreams) stream.end()
  })
  // Slack channel members may open a session whose thread they can steer.
  const isParticipant = async (user: AuthUser, session: Session) => Boolean(await slack?.participant(user, session))
  // A session in a Slack channel thread its owner shares is the only kind someone besides its owner can open.
  // A failed check reads as nobody, so a session that may be private never offers a cheer.
  const othersCanOpen = async (session: Session) => Boolean(await slack?.sharedWithOthers(session).catch(() => false))
  // Who cheered each file of a session, for someone who may open it. Undefined where the session has no cheering:
  // an incognito one, and one only its owner can open that nobody has cheered in. `joined` is a reader let in by Slack.
  async function sessionCheers(session: Session, joined: boolean): Promise<MediaCheers | undefined> {
    if (session.incognito) return undefined
    const cheers = await cheerStore(store).sessionCheers(session.id)
    return joined || Object.keys(cheers).length || await othersCanOpen(session) ? cheers : undefined
  }
  // All operations on a session, including replay, switching and approvals, use its owner's grant.
  app.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url
    if (!path?.startsWith("/api/sessions/:id") && path !== "/api/approvals/:id/decide") return
    const { id } = request.params as { id: string }
    const sessionId = path === "/api/approvals/:id/decide" ? (await store.getApproval(id))?.sessionId : id
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const session = sessionId && await store.getSession(sessionId)
    // An agent acting as the owner uses the session tools, which know which session is asking.
    if (session && session.incognito && (actingUser(request) || session.userId !== user.id)) {
      return reply.status(404).send({ error: "Session not found" })
    }
    if (session && session.userId !== user.id && participantRoutes.has(`${request.method === "HEAD" ? "GET" : request.method} ${path}`)
      && await isParticipant(user, session)) return
    // The cheer route decides for itself: a person who can no longer open the session may still take their own cheer back.
    if (session && session.userId !== user.id && request.method === "PUT" && path === "/api/sessions/:id/cheers/:name") return
    if (!session || session.userId !== user.id || (path.endsWith("/uploads/:fileId") && session.teamId !== user.teamId)) {
      return reply.status(404).send({ error: "Session not found" })
    }
    if (request.method === "POST" && path === "/api/sessions/:id/messages" && session.botId) {
      const bot = await botStore(store).getBot(session.botId)
      if (!bot || (session.taskKey && bot.ownerId !== user.id) || !await canUseBot(store, bot, user.id, user.teamId)) {
        return reply.status(404).send({ error: "Bot not found" })
      }
    }
    if (request.method === "DELETE" && (session.taskKey || session.isBotChat)) {
      const runs = await store.listRuns(session.id)
      if (runs.some(run => !run.finishedAt)) {
        return reply.status(409).send({ error: "Stop the active turn before deleting this session." })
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
        const rename = z.object({ name }).strict()
        const input = method === "POST" ? rename.parse(request.body)
          : z.union([rename, z.object({ isDefault: z.boolean() }).strict()]).parse(request.body)
        const { id } = request.params as { id?: string }
        if ("isDefault" in input && id) {
          if (!await store.setDefaultFolder(user.id, input.isDefault ? id : null, id)) {
            return reply.code(404).send({ error: "Project not found" })
          }
          return { ok: true }
        }
        if (!("name" in input)) return reply.code(400).send({ error: "Project name required" })
        const folder = await store.saveFolder(user.id, input.name, id)
        if (!folder) return reply.code(409).send({ error: "Project name already in use or project no longer available." })
        return { folder }
      },
    })
  }

  app.delete("/api/session-folders/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    if (!await store.deleteFolder(user.id, id)) return reply.code(404).send({ error: "Project not found" })
    return { ok: true }
  })

  app.patch("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const target = await store.getSession(id)
    if (target?.userId !== user.id) {
      const pin = z.object({ pinned: z.boolean() }).strict().safeParse(request.body)
      if (!target || !pin.success || !await store.pinSession(id, user.id, pin.data.pinned)) {
        return reply.code(404).send({ error: "Session not found" })
      }
      return { ok: true, session: { ...target, sandboxEndpoint: null, ...await sharedFields(target), pinned: pin.data.pinned } }
    }
    const input = z.union([
      z.object({ title: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f]+$/) }).strict(),
      z.object({ folderId: z.string().uuid().nullable() }).strict(),
      z.object({ pinned: z.boolean() }).strict(),
      z.object({ boardStage: ManualBoardStageSchema.nullable() }).strict(),
      z.object({ acknowledge: z.string().min(1) }).strict(),
      z.object({ permissionMode: PermissionModeSchema }).strict(),
      z.object({ reasoningEffort: ReasoningEffortSchema.nullable() }).strict(),
    ]).parse(request.body)
    if ("title" in input) {
      if (!await store.updateSession(id, { title: input.title, titleEdited: true })) {
        return reply.code(404).send({ error: "Session not found" })
      }
    } else if ("pinned" in input || "boardStage" in input || "reasoningEffort" in input || "permissionMode" in input) {
      if ("permissionMode" in input && input.permissionMode === "yolo" && !await readYoloAllowed(store)) {
        return reply.code(403).send({ error: new YoloDisabledError().message })
      }
      // Placing a card by hand answers whatever it was waiting on.
      const session = await store.updateSession(id, "boardStage" in input ? { ...input, needsYou: null } : input)
      if (!session) return reply.code(404).send({ error: "Session not found" })
      return { ok: true, session: { ...session, sandboxEndpoint: null } }
    } else if ("acknowledge" in input) {
      await store.acknowledgeAsk(id, input.acknowledge)
    } else if (!await store.moveSession(user.id, id, input.folderId)) {
      return reply.code(404).send({ error: "Session or project not found" })
    }
    return { ok: true }
  })

  app.get("/api/sessions", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    // A client the stream told which rows changed asks for those alone, and only those are read: the stream
    // speaks for the person's own sessions, and their list can hold thousands.
    const { ids } = request.query as { ids?: string }
    if (typeof ids === "string") {
      const wanted = await store.listSessions(user.id, { sidebar: true, ids: [...new Set(ids.split(","))].slice(0, MAX_SIGNALLED_ROWS) })
      const sessions = await attachReports(await attachCheckIns(user, await attachGoals(wanted.filter(session => !session.incognito || !actingUser(request)))))
      return { partial: true, sessions: sessions.map(session => ({ ...session, sandboxEndpoint: null })) }
    }
    const [owned, shared, folders] = await Promise.all([
      store.listSessions(user.id, { sidebar: true }), sharedSessions(user), store.listFolders(user.id),
    ])
    const sessions = await attachReports(await attachCheckIns(user, await attachGoals([...owned, ...shared.sessions]
      .filter(session => !session.incognito || (!actingUser(request) && session.userId === user.id)))))
    const rows = sessions.map(session => ({ ...session, sandboxEndpoint: null }))
    const body = JSON.stringify({ folders, sessions: rows,
      // Slack was slow about these. The client asks again shortly.
      ...(shared.pending.length && { sharedPending: shared.pending }) })
    // A client that already holds this exact list gets a 304 instead of the whole list again.
    const etag = `W/"${createHash("sha1").update(body).digest("base64url")}"`
    reply.header("etag", etag)
    if (request.headers["if-none-match"] === etag) return reply.code(304).send()
    return reply.type("application/json; charset=utf-8").send(body)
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
    // A client that asks for signals is told which rows changed and fetches them, so a change to one
    // session does not send the whole list. Without the flag every frame carries the whole list, as before.
    const { signal, rows: placesRows } = request.query as { signal?: string; rows?: string }
    const signals = signal === "1"
    // A client that also sends `rows=1` can place a new row and drop a removed one, so a session that appears
    // or goes away is named like any other change. Agents start sessions all the time, and without this each
    // one sends the whole list again.
    const places = placesRows === "1"
    let sentRows: Map<string, string> | null = null
    let sentRest: string | null = null
    const changedRows = (sessions: Session[], rest: string): { changed: string[] | "all"; added?: string[]; removed?: string[] } => {
      const rows = new Map(sessions.map(session => [session.id, createHash("sha1").update(JSON.stringify(session)).digest("base64")]))
      const previous = sentRows
      const sameRest = previous !== null && rest === sentRest
      sentRows = rows
      sentRest = rest
      if (!sameRest || (!places && rows.size !== previous.size)) return { changed: "all" }
      const changed: string[] = []
      const added: string[] = []
      for (const [id, row] of rows) {
        const before = previous.get(id)
        if (before === undefined) added.push(id)
        else if (before !== row) changed.push(id)
      }
      const removed = [...previous.keys()].filter(id => !rows.has(id))
      const named = changed.length + added.length + removed.length
      if (!named || named > MAX_SIGNALLED_ROWS || (!places && added.length + removed.length)) return { changed: "all" }
      return { changed, ...(added.length && { added }), ...(removed.length && { removed }) }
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

    let pendingSessions: { sessions: Session[]; rest: string } | null = null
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
          // A snapshot without goals, check-ins or report-back flags is still worth sending.
          const sessions = await attachReports(await attachCheckIns(user, await attachGoals(next.sessions).catch(() => next.sessions)))
          sendSse(signals ? changedRows(sessions, next.rest) : { sessions })
        }
      } finally {
        flushing = false
      }
    }

    unsubscribe = orchestrator.watchSessions(
      user.id,
      (sessions, rest) => {
        if (closed) return
        pendingSessions = { sessions, rest }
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
        if (!reply.raw.writableEnded) reply.raw.write(heartbeatFrame(request))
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
    if (input.botId && (await botStore(store).getBot(input.botId))?.ownerId !== user.id) {
      return reply.code(404).send({ error: "Bot not found" })
    }
    const parent = input.parentSessionId ? await store.getSession(input.parentSessionId) : undefined
    if (parent && parent.userId !== user.id) {
      return reply.code(404).send({ error: "Parent session not found" })
    }
    const uploads = input.uploadIds
    // A new chat's files are claimed once. Its retry needs the key that finds that chat again.
    if (uploads && !(input.prompt?.trim() && input.operationKey)) return reply.code(400).send({ error: "Expected a message and an operation key." })

    let folderId = input.folderId
    if (folderId !== null && (folderId !== undefined || !input.botId)) {
      const folders = await store.listFolders(user.id)
      if (folderId !== undefined && !folders.some(folder => folder.id === folderId)) {
        return reply.code(404).send({ error: "Project not found" })
      }
      folderId ??= folders.find(folder => folder.isDefault)?.id
    }
    const fromMcp = input.operationKey?.startsWith(mcpCreatePrefix)
    if (input.operationKey?.startsWith(taskFollowupPrefix) || input.operationKey?.startsWith(wakePrefix)
      || (fromMcp && (!actingUser(request) || uploads))) return reply.code(400).send({ error: "Reserved operation key." })
    if (input.botId && input.mentions?.length) return reply.code(400).send({ error: "Mentions require a chat session." })
    if (input.unpersonalized && !input.incognito) return reply.code(400).send({ error: "Only an incognito chat can be unpersonalized." })
    // A bot brings its own memory, and a personalized parent would open the past sessions this setting leaves out.
    if (input.unpersonalized && (input.botId || (parent && !parent.unpersonalized))) {
      return reply.code(400).send({ error: "An unpersonalized chat can't use a bot or start from a personalized chat." })
    }
    const unpersonalized = input.unpersonalized || (!input.botId && parent?.unpersonalized)
    if (unpersonalized && input.mentions?.length) return reply.code(400).send({ error: unpersonalizedMentions })
    const backlog = input.boardStage === "backlog"
    // A call on Home has no session to keep its words in until now. Only a person's own chat can be spoken with.
    // A create that can find an earlier chat again by its key takes no turns, so they only ever open a chat made here.
    const talk = input.botId || backlog || uploads || fromMcp ? [] : input.talk ?? []
    // A call that asked for no work is named for the first thing the person said.
    const spoken = talk.find(turn => turn.role === "user")?.text
    const selection = backlog ? undefined : await skills.select(user.id, input.prompt ?? "", input.mentions)
    const session = await orchestrator.createSession({
      // Reuse the existing conversation binding if a sender retries a lost response.
      conversation: uploads ? { key: `web:${JSON.stringify([user.id, user.teamId, input.operationKey])}` }
        // A person's MCP client retries by key too. Its keys are kept apart from the web app's, so it is never handed a web chat.
        : fromMcp ? { key: `mcp:${JSON.stringify([user.id, user.teamId, input.operationKey])}` } : undefined,
      userId: user.id,
      teamId: user.teamId,
      isAdmin: user.role === "admin",
      title: input.title ?? (input.prompt?.trim() ? readableTitle(input.prompt) : spoken ? readableTitle(spoken) : input.prompt === undefined ? undefined : readableTitle(input.prompt)),
      titleEdited: input.title !== undefined,
      harnessId: input.harnessId,
      blueprintId: input.blueprintId,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      folderId,
      boardStage: input.boardStage ?? null,
      backlogDraft: backlog && input.prompt?.trim() ? { content: input.prompt, mentions: input.mentions } : undefined,
      parentSessionId: input.parentSessionId,
      botId: input.botId,
      incognito: input.incognito || undefined,
      unpersonalized: input.unpersonalized || undefined,
      acting: Boolean(actingUser(request)),
    })

    // A chat that could not be opened as asked, by its spoken turns or its first message, is not left behind. With
    // turns the chat is always one this request made. Without them this removes only a chat that is still empty.
    const discard = () => store.withSession(session.id, async (tx, current) => {
      if (current.latestEventSeq <= talk.length) await tx.deleteSession(session.id)
    }).catch(() => {})
    try {
      await keepTalkTurns(store, orchestrator, session.id, talk)
    } catch (error) {
      await discard()
      throw error
    }
    const started = !backlog && input.prompt?.trim()
      ? await orchestrator.startTurn({
          interactive: true, uploads,
          sessionId: session.id,
          prompt: input.prompt, userAuthored: true,
          initiator: { source: "web", userId: user.id },
          ...selection,
          modelId: input.modelId,
          operationKey: input.operationKey,
          userId: user.id,
          teamId: user.teamId,
        }).catch(async error => {
          // A refused first message leaves no empty chat behind.
          await discard()
          throw error
        })
      : null
    if (started?.deduplicated && started.run.prompt !== input.prompt) {
      return reply.code(409).send({ error: "This operation key was already used with a different prompt." })
    }
    return reply.status(201).send({ session: { ...session, sandboxEndpoint: null }, run: started?.run ?? null, event: started?.event ?? null })
  })

  app.get("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const query = request.query as { metadataOnly?: string; tail?: string }
    const metadataOnly = query.metadataOnly === "true"
    // A long conversation is megabytes of events. A reader who asks for its tail gets only the latest ones,
    // and the cursor they start after, and reads the rest from /history. Without it every event is returned.
    const tail = query.tail === undefined ? undefined : eventCount(query.tail, MAX_EVENT_PAGE)
    if (tail === null) return reply.code(400).send({ error: `Tail must be a whole number from 1 to ${MAX_EVENT_PAGE}` })
    const eventsAfter = tail === undefined ? 0 : Math.max(0, session.latestEventSeq - tail)
    const shared = session.userId !== user.id
    const [events, runs, approvals, policy, goal, handoffs] = await Promise.all([
      metadataOnly ? [] : store.listEvents(id, eventsAfter),
      // The event snapshot may predate a just-queued run or be omitted entirely.
      store.listRuns(id, { unfinishedOnly: metadataOnly, authored: true }),
      store.listApprovals(id),
      BotPolicy.load(store, session),
      goalStore(store).sessionGoal(id),
      shared ? undefined : store.listLocalHandoffs(id),
    ])
    // Read after the events, so a cheer that is in them is in this too. A later one arrives on the stream.
    const cheers = await sessionCheers(session, shared)
    return {
      session: { ...session, sandboxEndpoint: null, botPersonalTools: policy?.isPrivateChat, goal: goalSummary(goal),
        ...(cheers && { cheers }),
        ...(shared && { ...await sharedFields(session), pinned: undefined }) },
      // Only the owner can decide an approval.
      events, approvals: shared ? [] : approvals, runs,
      ...(tail !== undefined && !metadataOnly && { eventsAfter }),
      ...(handoffs && { localHandoffs: handoffs.map(handoff => ({ ...handoff, url: orchestrator.localHandoffUrl(id, handoff.runId) })) }),
    }
  })

  // Earlier events are read a page at a time, so no response has to carry a whole conversation. A page ends
  // just before `before`, and its `eventsAfter` is 0 once the first event has been reached.
  app.get("/api/sessions/:id/history", async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = request.query as { before?: string; limit?: string }
    const before = eventCount(query.before ?? "", 2 ** 31 - 1)
    const limit = query.limit === undefined ? HISTORY_PAGE : eventCount(query.limit, MAX_EVENT_PAGE)
    if (before === null || limit === null) {
      return reply.code(400).send({ error: `Expected an event sequence to read before, and a limit from 1 to ${MAX_EVENT_PAGE}` })
    }
    const eventsAfter = Math.max(0, before - 1 - limit)
    return { events: await store.listEvents(id, eventsAfter, undefined, before - 1), eventsAfter }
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

  // A small still of a picture the session showed, for its sidebar row. The name never changes what it holds,
  // so a browser keeps it. Videos have no still.
  app.get<{ Params: { id: string; source: string; name: string } }>("/api/sessions/:id/thumbnails/:source/:name", async (request, reply) => {
    const { id, source, name } = request.params
    reply.header("cache-control", "private, no-store")
    if (request.headers["sec-fetch-site"] === "cross-site") return reply.code(404).send()
    let bytes: Buffer | undefined
    if (source === "images" && GeneratedImageName.safeParse(name).success) {
      bytes = await store.getImage(id, name)
    } else if (source === "media" && SharedMediaName.safeParse(name).success) {
      const media = await store.media.get(id, name)
      const body = media?.mimeType.startsWith("image/") && await store.media.read(id, name, 0, media.size - 1)
      if (body) bytes = Buffer.concat(await body.toArray())
    }
    const thumbnail = bytes && await sessionThumbnail(bytes)
    if (!thumbnail) return reply.code(404).send()
    return reply.type("image/webp")
      .header("cache-control", "private, max-age=86400, immutable")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .send(thumbnail)
  })

  app.route<{ Params: { id: string; name: string } }>({
    method: ["GET", "HEAD"], url: "/api/sessions/:id/media/:name",
    async handler(request, reply) {
      const { id, name } = request.params
      reply.header("cache-control", "private, no-store")
      if (!SharedMediaName.safeParse(name).success || request.headers["sec-fetch-site"] === "cross-site") {
        return reply.code(404).send()
      }
      const media = await store.media.get(id, name)
      if (!media) return reply.code(404).send()
      const { size, mimeType } = media
      // The type comes from the bytes sniffed when the file was saved, never from its name.
      reply.type(mimeType).header("accept-ranges", "bytes")
        .header("x-content-type-options", "nosniff")
        .header("cross-origin-resource-policy", "same-origin")
        .header("content-disposition", `inline; filename="${name}"`)
      if (request.method === "HEAD") return reply.header("content-length", size).send()
      // Browsers seek to the MP4 index before playback. Serve a single range.
      let start = 0, end = size - 1
      const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "")
      if (range && (range[1] || range[2]) && !request.headers["if-range"]) {
        start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
        end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
        if (start > end) return reply.code(416).header("content-range", `bytes */${size}`).send()
        reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`)
      }
      const body = await store.media.read(id, name, start, end)
      if (!body) return reply.code(404).send()
      return reply.header("content-length", end - start + 1).send(body)
    },
  })

  app.delete("/api/sessions/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    // A live goal is a standing commitment; deleting the session ends it silently.
    const { force } = request.query as { force?: string }
    if (force !== "true") {
      const goal = await goalStore(store).sessionGoal(id)
      if (goal && LIVE_GOAL_STATES.includes(goal.state)) {
        return reply.status(409).send({ error: `This session has a ${goal.state} goal. Cancel it first, or delete with ?force=true.` })
      }
    }
    const deleted = await orchestrator.deleteSession(id)
    return reply.status(deleted ? 200 : 404).send({ ok: deleted })
  })

  // Owner controls for this session's persistent goal; ownership is enforced
  // by the /api/sessions/:id preHandler, mirroring the Slack !goal commands.
  app.patch("/api/sessions/:id/goal", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const { op } = z.object({ op: z.enum(["pause", "resume", "cancel"]) }).strict().parse(request.body)
    const goals = orchestrator.goals
    const result = op === "pause" ? await goals.pause(session)
      : op === "resume" ? await goals.resume(session) : await goals.cancel(session)
    if (result === null) return reply.status(404).send({ error: "This session has no goal." })
    if (typeof result === "string") return reply.status(409).send({ error: result })
    return { ok: true, goal: goalSummary(result) }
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

  app.get<{ Params: { id: string; runId: string } }>("/api/sessions/:id/git/handoffs/:runId", async (request, reply) => {
    const { id, runId } = request.params
    reply.header("cache-control", "private, no-store")
    const patch = await store.getLocalHandoff(id, runId)
    if (!patch) return reply.status(404).send({ error: "Local handoff not found" })
    return reply.type("text/x-patch")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-disposition", 'attachment; filename="local-handoff.patch"')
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

  app.get("/api/sessions/:id/workspace/image", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.code(404).send()
    const query = WorkspaceFileQuery.parse(request.query)
    // Screenshots are often larger than the text preview limit.
    const file = await orchestrator.sharedWorkspaceFile(session, query.file)
    if (file.truncated) return reply.code(404).send()
    const bytes = Buffer.from(file.content, "base64")
    const mediaType = imageType(bytes)
    if (!mediaType) return reply.code(404).send()
    return reply.type(mediaType).header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff").header("cross-origin-resource-policy", "same-origin").send(bytes)
  })

  app.route<{ Params: { id: string } }>({
    method: ["GET", "HEAD"], url: "/api/sessions/:id/workspace/media",
    async handler(request, reply) {
      const session = await store.getSession(request.params.id)
      if (!session || request.headers["sec-fetch-site"] === "cross-site") return reply.code(404).send()
      const { file } = WorkspaceFileQuery.parse(request.query)
      reply.header("cache-control", "private, no-store").header("cross-origin-resource-policy", "same-origin")
      return proxyMedia(request, reply, WORKSPACE_MEDIA_TYPES, (signal, range) =>
        orchestrator.workspaceMedia(session, file, { method: request.method, signal, range }))
    },
  })

  // Owner only: these act on the Git host as the caller, and only for pull requests this session published,
  // including one a follow-up session has since taken over.
  const trackedChange = async (id: string, ref: PullRequestRef) => {
    const tracked = await store.getSessionPullRequest(ref.repository, ref.number)
    if (!tracked || (tracked.sessionId !== id && !tracked.sessionIds.includes(id))) throw new GitHubAccessError("This session has no such pull request.", 404)
    const { provider, repo } = await orchestrator.git.registry.route(ref.repository)
    return { provider, ref: { repo, number: ref.number } }
  }
  app.get("/api/sessions/:id/pull-request", async (request, reply) => {
    const { id } = request.params as { id: string }
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { provider, ref } = await trackedChange(id, PullRequestRefSchema.parse(request.query))
    reply.header("cache-control", "private, no-store")
    return provider.changes.review(user.id, ref)
  })
  app.post("/api/sessions/:id/pull-request", async (request, reply) => {
    const { id } = request.params as { id: string }
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const input = PullRequestActionSchema.parse(request.body)
    const { provider, ref } = await trackedChange(id, input)
    // The webhook records the new state and announces a merge, as for one made on the host.
    await provider.changes.change(user.id, ref, input)
    return { ok: true }
  })

  app.post("/api/sessions/:id/pull-requests", async (request, reply) => {
    const { id } = request.params as { id: string }
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const input = OpenSessionPullRequest.parse(request.body)
    return reply.status(201).send(await orchestrator.git.pullRequests.open(session, input))
  })

  app.post("/api/sessions/:id/messages", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = SendMessageInputSchema.parse(request.body)
    const uploads = input.uploadIds
    if (input.operationKey?.startsWith(taskFollowupPrefix) || input.operationKey?.startsWith(wakePrefix)) return reply.code(400).send({ error: "Reserved operation key." })
    const operationKey = input.operationKey ?? `op-${randomUUID()}`

    const target = await store.getSession(id)
    if (target && target.userId !== user.id) {
      if (uploads || input.mentions?.length) {
        return reply.code(400).send({ error: "Attach files and tools in the Slack thread. Only text can be sent here." })
      }
      if (!slack) return reply.code(404).send({ error: "Session not found" })
      await slack.participantMessage(user, target, input.content, operationKey)
      return reply.status(202).send({ ok: true })
    }

    if (target?.unpersonalized && input.mentions?.length) return reply.code(400).send({ error: unpersonalizedMentions })
    const selection = await skills.select(user.id, input.content, input.mentions)
    const shared = await chats?.webMessage({ id, userId: user.id, teamId: user.teamId })
    const steered = !uploads && !input.mentions?.length && !pullRequestApprovalId(input.content) && await orchestrator.steerWebTurn({
      sessionId: id, userId: user.id, teamId: user.teamId, operationKey, prompt: input.content, userAuthored: true,
      modelId: input.modelId, reasoningEffort: input.reasoningEffort, onQueued: shared?.onQueued,
    })
    if (steered) {
      if (steered.outcome === "injected") {
        shared?.publish(steered.activeRun.id)
        return reply.status(202).send({ run: steered.activeRun, steered: true })
      }
      if (steered.outcome === "uncertain") return reply.status(202).send({ deduplicated: true })
    }

    const result = await orchestrator.startWebTurn({
      interactive: true, uploads,
      sessionId: id,
      prompt: input.content, userAuthored: true,
      initiator: { source: "web", userId: user.id },
      onQueued: shared?.onQueued,
      ...selection,
      modelId: input.modelId, reasoningEffort: input.reasoningEffort,
      operationKey,
      userId: user.id,
      teamId: user.teamId,
    })
    if (!result) return reply.status(202).send({ deduplicated: true })
    if (result.deduplicated) {
      const [run] = visibleRuns([result.run], await store.listEvents(id))
      return reply.status(202).send({ run, deduplicated: true })
    }
    shared?.publish(result.run.id)
    return reply.status(202).send({ run: result.run, deduplicated: result.deduplicated })
  })

  app.post("/api/sessions/:id/feedback", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const input = SessionFeedbackInputSchema.parse(request.body)
    const session = await store.getSession(id)
    if (!session) return reply.status(404).send({ error: "Session not found" })
    const outcome = await postHog.capture(session, {
      expectations: input.expectations, userId: user.id, surface: "web",
    })
    return { outcome }
  })

  // A person cheers a picture or video the session showed, once, or takes their cheer back. Whoever may open the
  // session may cheer in it. It is said only to the pages that have the session open: nothing is sent to anyone,
  // and no list of sessions changes.
  app.put<{ Params: { id: string; name: string } }>("/api/sessions/:id/cheers/:name", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id, name } = request.params
    const input = MediaCheerInputSchema.safeParse(request.body)
    if (!input.success) return reply.status(400).send({ error: "Say whether to cheer." })
    const { cheered } = input.data
    const session = await store.getSession(id)
    // A cheer is a person's own. An incognito session keeps none, and an agent acting for its owner leaves none.
    if (!session || session.incognito || actingUser(request)) return reply.status(404).send({ error: "Session not found" })
    reply.header("cache-control", "private, no-store")
    const person: MediaCheer = { userId: user.id, name: user.name?.trim() || user.email?.trim() || "A teammate" }
    const joined = session.userId !== user.id
    if (joined && !await isParticipant(user, session)) {
      // Someone who can no longer open the session takes back a cheer they gave, and learns nothing else about it.
      const removed = !cheered && await store.withSession(id, async tx => {
        const kept = cheerStore(tx)
        if (!await kept.setCheer(id, name, person, false)) return false
        await tx.appendEvent(id, null, "media_cheered", { name, cheers: await kept.fileCheers(id, name) })
        tx.afterCommit(() => orchestrator.announceEvents(id))
        return true
      })
      return removed ? { cheers: [], seq: 0 } : reply.status(404).send({ error: "Session not found" })
    }
    const shown = GeneratedImageName.safeParse(name).success ? await store.getImage(id, name)
      : SharedMediaName.safeParse(name).success && await store.media.get(id, name)
    if (!shown) return reply.status(404).send({ error: "File not found" })
    // A first cheer needs a session that has cheering. One already given can always be taken back.
    if (cheered && !await sessionCheers(session, joined)) {
      return reply.status(409).send({ error: "Only you can open this session." })
    }
    return store.withSession(id, async (tx, current) => {
      const kept = cheerStore(tx)
      if (!await kept.setCheer(id, name, person, cheered)) return { cheers: await kept.fileCheers(id, name), seq: current.latestEventSeq }
      const cheers = await kept.fileCheers(id, name)
      const { seq } = await tx.appendEvent(id, null, "media_cheered", { name, cheers })
      tx.afterCommit(() => orchestrator.announceEvents(id))
      return { cheers, seq }
    })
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
    const session = await orchestrator.switchHarness({
      sessionId: id,
      harnessId: input.harnessId,
      modelId: input.modelId,
      fallbackModelId: input.fallbackModelId,
      blueprintId: input.blueprintId,
      userId: user.id,
      isAdmin: user.role === "admin",
      preserveBotChat: true,
      inPlace: input.inPlace,
    })
    return reply.status(session.id === id ? 200 : 201).send({ session })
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
    const span = trace.getActiveSpan()
    const liveAfter = Math.max(afterSeq, session.latestEventSeq)
    const observedRuns = new Set<string>()
    const unsubscribe = orchestrator.watchEvents(id, afterSeq, evt => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      reply.raw.write(`id: ${evt.seq}\ndata: ${JSON.stringify(evt)}\n\n`)
      if (evt.runId && evt.seq > liveAfter && !observedRuns.has(evt.runId)) {
        const kind = evt.kind === "status" && evt.payload.code === "long_wait" ? "progress"
          : (evt.kind === "assistant_delta" || evt.kind === "assistant_segment" || evt.kind === "assistant_message") ? "assistant" : undefined
        const text = kind === "progress" ? evt.payload.message : evt.payload.text
        if (kind && typeof text === "string" && hasVisibleText(text)) {
          const runId = evt.runId
          const at = Date.now()
          if (observedRuns.size >= 256) observedRuns.delete(observedRuns.values().next().value!)
          observedRuns.add(runId)
          void store.getRun(runId).then(run => {
            if (run) recordRunTiming(store, run, "web", kind, at)
          }).catch(() => {})
        }
      }
      if (evt.kind === "approval_request" && typeof evt.payload.approvalId === "string") {
        span?.addEvent("approval_request", { "moyai.approval_id": evt.payload.approvalId })
      }
    }, () => {
      reply.raw.end() // EventSource reconnects with its last committed cursor.
    })

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(heartbeatFrame(request))
      // Leaving the channel, unlinking or an owner's revoke ends a participant's stream.
      if (session.userId !== user.id) void isParticipant(user, session).then(allowed => { if (!allowed) reply.raw.end() }, () => {})
    }, 15_000)

    reply.raw.on("close", () => {
      eventStreams.delete(reply.raw)
      clearInterval(heartbeat)
      unsubscribe()
    })

    return reply
  })

  // Approvals
  app.get("/api/approvals", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const query = request.query as { sessionId?: string }
    const approvals = await store.listApprovals(query.sessionId)
    const acting = actingUser(request)
    const owned = new Set((await store.listSessions(user.id))
      .filter((session) => !acting || !session.incognito).map((session) => session.id))
    return { approvals: approvals.filter((approval) => owned.has(approval.sessionId)) }
  })

  app.post("/api/approvals/:id/decide", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as { approved: boolean; always?: boolean; reason?: string }
    if (typeof body.approved !== "boolean") return reply.status(400).send({ error: "Expected a boolean approval decision" })
    if (body.always !== undefined && typeof body.always !== "boolean") return reply.status(400).send({ error: "Expected a boolean always flag" })
    const updated = await orchestrator.decideApproval(id, body.approved, user.id, body.reason, body.always === true)
    return { approval: updated }
  })
}
