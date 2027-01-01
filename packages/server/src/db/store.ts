import type { SessionFolder } from "@moyai/shared"
import { randomUUID } from "node:crypto"
import { assertSnapshot } from "./snapshot.js"
import pg from "pg"
import { MemoryAttachments, PostgresAttachments, type AttachmentStore } from "./attachments.js"
import { MemoryMedia, PostgresMedia, type MediaStore } from "./media.js"
import type { MemorySlice, SliceMethods, SliceOperation, StoreSlice } from "./slice.js"
import { outcomesSlice } from "../plugins/outcomes/store.js"
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm"
import { PostgresWarmSlots } from "../runtime/warm-slots.js"
import type { SessionWake, WakeQuery } from "../runtime/session-wakes.js"
import type { Goal, GoalState } from "../runtime/goals.js"
import { runWakesParent, taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import {
  SandboxPluginSchema,
  GeneratedImageName,
  SharedMediaName,
  slackVisibleText,
  toolActivity,
  type Approval,
  type Automation,
  type Bot,
  type Connection,
  type Outcome,
  type OutcomeData,
  type OutcomePost,
  type LocalHandoff,
  type SandboxPlugin,
  type UserRole,
  type Run,
  type RunStatus,
  type Session,
  type SessionEvent,
  type SessionEventKind,
  type SessionPullRequestSummary,
} from "@moyai/shared"
import {
  approvalsTable,
  automationsTable,
  BOOTSTRAP_STATEMENTS,
  botsTable,
  connectionsTable,
  runsTable,
  sandboxPluginsTable,
  sessionEventsTable,
  sessionPullRequestsTable,
  sessionsTable,
  usersTable,
  appSettingsTable,
  webhookDeliveriesTable,
} from "./schema.js"

// A pre-execution claim from an older server has no execution trace yet.
const unstartedTaskFollowup = sql`(starts_with(r.operation_key, ${taskFollowupPrefix}) OR starts_with(r.operation_key, ${wakePrefix})) AND
  (r.status = 'queued' OR (r.status = 'running' AND r.trace_id IS NULL))`

// Refresh tokens rotate. Serialize refresh, replacement and logout for the same account.
type GrantUpdate = (encrypted: string | null, store: Store) => Promise<string | null>

export type MoyaiApiDenial = {
  route: string
  reason: string
  errorClass: `orchestration.moyai_api.${string}`
}
const MAX_RUN_API_DENIALS = 128

const transcriptFields = ["harnessName", "title", "status", "taskId", "name", "callId", "sourceRunId", "text", "message"]
/** How the error of a run that a before("turn") hook blocked starts. Such a run is left out of later transcripts. */
export const blockedTurnError = "Turn blocked by "
type TranscriptEntry = Pick<SessionEvent, "kind" | "payload">
type TranscriptContext = { events: TranscriptEntry[]; truncated: boolean }

export interface DirectoryUser {
  id: string
  email: string
  name: string
  role: UserRole
  teamId: string | null
  passwordHash: string | null
  disabled: boolean
  sessionEpoch: number
  /** Gateway grants this person holds, one per team they signed in with. */
  grantIds: string[]
  createdAt: string
  lastSignInAt: string | null
  /** The identity provider vouched for `email`, or an admin assigned it. Unverified emails stay out of workload identity tokens. */
  emailVerified?: boolean
}

export type UserPatch = Partial<Pick<DirectoryUser, "email" | "name" | "role" | "teamId" | "passwordHash" | "disabled" | "lastSignInAt" | "emailVerified">>
  & { revokeSessions?: boolean; addGrantId?: string }

export interface StoredSetting {
  value: Record<string, unknown>
  updatedAt: string
}

/** A pull request a session opened, tracked for session metadata and analytics. */
export interface SessionPullRequest {
  repository: string
  prNumber: number
  sessionId: string
  /** Every session that ever published this pull request, current owner included. */
  sessionIds: string[]
  branch: string
  headSha: string
  status: "open" | "clean" | "merged" | "closed"
  closeCheckAt?: string | null
  updatedAt: string
}

export type SessionPullRequestPatch = Partial<Omit<SessionPullRequest, "repository" | "prNumber" | "sessionIds" | "updatedAt">>
type PullRequestSnapshot = Pick<SessionPullRequest, "headSha" | "status" | "closeCheckAt">
const CLOSE_CHECK_BATCH_SIZE = 25
// A missed webhook would otherwise leave a finished pull request open forever.
const OPEN_CHECK_INTERVAL_MS = 6 * 60 * 60_000

export class CheckpointArchiveGone extends Error {
  statusCode = 409
  constructor(key: string) {
    super(`Checkpoint archive ${key} is no longer available. Retry with a current checkpoint.`)
  }
}

export class SessionNotFound extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} not found`)
  }
}

export class DirectoryConflict extends Error {
  statusCode = 409
}

const LAST_ADMIN = "Keep at least one active admin."
const isActiveAdmin = (user: Pick<DirectoryUser, "role" | "disabled"> | null) => user?.role === "admin" && !user.disabled
const DUPLICATE_EMAIL = "A password account with this email already exists."

type ApprovalDecision = Pick<Approval, "status" | "decidedBy" | "decidedAt" | "always">

interface ConversationMessage {
  seq: number
  /** "error" is a turn that failed; its text is the failure the owner saw in place of a reply. */
  role: "user" | "assistant" | "error"
  text: string
  at: string
  /** A wake or delegated result the platform queued. Its text is not something the person just typed. */
  automatic?: true
}

export interface SessionTextMatch {
  session: Session
  /** The most recent matching conversation message, or null when only the title matched. */
  match: string | null
}

type PreviewOptions = { userAuthored?: boolean }
type SidebarMessage = NonNullable<Session["lastUserMessage"]> & { slackTs?: string }

function eventUpdatesActivity(kind: SessionEventKind, payload: Record<string, unknown>) {
  return kind !== "sandbox_checkpoint_failed" && !(kind === "status" && payload.code === "checkpoint_abandoned")
}

/**
 * What the sidebar row says the agent is doing. A tool names its step when it starts, and any new message clears it.
 * Undefined leaves the row as it is.
 */
function sidebarActivity(kind: SessionEventKind, payload: Record<string, unknown>) {
  if (kind === "tool_call") return toolActivity(payload)
  if (kind === "user_message") return null
}

/** The picture or video a session last showed, which its sidebar row shows small. */
function sidebarProof(kind: SessionEventKind, payload: Record<string, unknown>) {
  if (kind === "generated_image" && GeneratedImageName.safeParse(payload.name).success) return `images/${payload.name}`
  if (kind === "shared_file" && SharedMediaName.safeParse(payload.name).success) return `media/${payload.name}`
}

// Project only the authored event text. Run prompts can include private thread context.
function sidebarMessage(kind: SessionEventKind, payload: Record<string, unknown>, options?: PreviewOptions) {
  if (kind !== "user_message" || !options?.userAuthored || typeof payload.text !== "string") return
  const source = payload.source as { kind?: string; ts?: string } | undefined
  const slack = source?.kind === "slack"
  const text = (slack ? slackVisibleText(payload.text) : payload.text).replace(/\s+/g, " ").trim()
  // Leave the full message in the transcript. Avoid cutting a surrogate pair.
  return { text: text.slice(0, 96).replace(/[\uD800-\uDBFF]$/, ""), slackTs: slack ? source.ts : undefined }
}

const sessionSearchKinds = ["user_message", "assistant_message"] as const satisfies readonly SessionEventKind[]

function likePattern(query: string): string {
  return "%" + query.replace(/[\\%_]/g, c => "\\" + c) + "%"
}

// Compare the decision and sandbox binding again under the lock. A delayed
// response must never reopen a finished run or affect a replacement sandbox.
function canChangeApproval(
  expected: Approval,
  target: Session,
  approval: Approval,
  run: Run,
  session: Session,
) {
  if (approval.status !== expected.status || approval.decidedAt !== expected.decidedAt) return false
  if (run.finishedAt || run.status !== session.status || run.sessionId !== session.id) return false
  if (run.sandboxId !== session.sandboxId || run.writerEpoch !== session.writerEpoch) return false
  if (session.writerEpoch !== target.writerEpoch || session.sandboxId !== target.sandboxId) return false
  if (session.sandboxEndpoint !== target.sandboxEndpoint) return false
  // A failed delivery can be rolled back while other permissions are pending.
  return run.status === "waiting_approval" || (expected.status !== "pending" && run.status === "running")
}

type AutomationOutcome = {
  attempt?: number
  expectedSessionId?: string
  lastRunAt?: string
  lastRunSessionId?: string | null
  lastRunStatus: Automation["lastRunStatus"]
  lastRunError?: string | null
  lastStartError?: string | null
}

export type ToolUseCount = {
  sessionId: string
  kind: "tool_call" | "skill_loaded"
  name: string
  /** YYYY-MM-DD the calls were made on, in the requested time zone. */
  day: string
  count: number
}

export interface Store {
  readonly attachments: AttachmentStore
  readonly media: MediaStore
  /** Storage a feature owns. Inside a transaction, its calls run in that transaction. */
  slice<T extends SliceMethods<T>>(slice: StoreSlice<T>): T
  withSession<T>(id: string, fn: (store: Store, session: Session) => Promise<T>): Promise<T>
  /** Runs the callback once this store's transaction commits, or at once outside one. A rolled-back transaction drops it. */
  afterCommit(callback: () => void): void
  hasUnfinishedRun(sessionId: string): Promise<boolean>
  getGatewayGrant(userId: string): Promise<string | null>
  updateGatewayGrant(userId: string, update: GrantUpdate): Promise<void>
  listGatewayGrants(prefix: string, suffix?: string): Promise<{ key: string; encrypted: string }[]>
  init(): Promise<void>
  close(): Promise<void>

  // Mutations are serialized with the owning session, including queue admission.
  sessionWakes(query: WakeQuery): Promise<SessionWake[]>
  saveWake(wake: SessionWake): Promise<void>
  removeWake(sessionId: string, id: string): Promise<void>

  // Persistent goals, one per session, serialized with the owning session.
  sessionGoal(sessionId: string): Promise<Goal | null>
  saveGoal(goal: Goal): Promise<void>
  removeGoal(sessionId: string): Promise<void>
  listGoals(states: GoalState[]): Promise<Goal[]>

  // Sessions
  createSession(session: Session): Promise<Session>
  reuseBotChat(userId: string, botId: string, title: string): Promise<Session | null>
  getSession(id: string, lock?: "update"): Promise<Session | null>
  sessionExists(id: string): Promise<boolean>
  listFolders(userId: string): Promise<SessionFolder[]>
  setDefaultFolder(userId: string, folderId: string | null, scopedId?: string): Promise<boolean>
  saveFolder(userId: string, name: string, id?: string): Promise<SessionFolder | null>
  deleteFolder(userId: string, id: string): Promise<boolean>
  moveSession(userId: string, id: string, folderId: string | null): Promise<boolean>
  listSessions(userId?: string, options?: { sidebar: boolean }): Promise<Session[]>
  /**
   * Sessions `userId` has messaged or pinned but does not own, with their own pin: pinned first, then most recently updated.
   * The caller checks current access.
   */
  participatedSessions(userId: string, limit: number): Promise<Session[]>
  /** Pins a session in one person's sidebar. Pinning or unpinning someone else's session also joins it. */
  pinSession(id: string, userId: string, pinned: boolean): Promise<boolean>
  /** Sessions `userId` owns whose title or conversation text contains `query` (case-insensitive), most recently active first. */
  /** Matches by title or conversation text, most recently active first, optionally only those active at or after `activeSince`. */
  searchSessions(userId: string, query: string, limit: number, activeSince?: string): Promise<SessionTextMatch[]>
  /** Makes a bot's past sessions for this user, and the sessions those started, incognito. */
  hideBotSessions(botId: string, userId: string): Promise<void>
  /** Newest first, excluding non-conversation events. */
  conversationPage(sessionId: string, beforeSeq: number | undefined, limit: number, maxChars: number): Promise<ConversationMessage[]>
  /** The last assistant message one run wrote, cut to `maxChars`, or null when it wrote none. */
  runReply(sessionId: string, runId: string, maxChars: number): Promise<string | null>
  updateSession(id: string, patch: Partial<Session>, requireCheckpointArchive?: boolean): Promise<Session | null>
  /** Clears what the agent asked for, unless it has since asked for something else. */
  acknowledgeAsk(id: string, ask: string): Promise<void>
  deleteSession(id: string): Promise<boolean>
  incrementWriterEpoch(id: string): Promise<number>

  // Keep image bytes out of event replay, model history and session listings.
  saveImage(sessionId: string, name: string, bytes: Buffer): Promise<void>
  getImage(sessionId: string, name: string): Promise<Buffer | undefined>
  saveLocalHandoff(sessionId: string, handoff: LocalHandoff, bytes: Buffer): Promise<LocalHandoff>
  listLocalHandoffs(sessionId: string): Promise<LocalHandoff[]>
  getLocalHandoff(sessionId: string, runId: string): Promise<Buffer | undefined>

  // Serialize admission across replicas until the session, first turn and command commit.
  withTaskLock<T>(botId: string | null, automationId: string | null, fn: (store: Store) => Promise<T>): Promise<T>
  findTask(key: string): Promise<Session | null>
  countTasks(scope: { botId: string } | { automationId: string }): Promise<number>
  /** How each of an automation's runs went, by session. Later messages in that session do not change it. */
  automationRunStatuses(automationId: string): Promise<Record<string, RunStatus>>
  noteAutomationRun(id: string): Promise<void>
  nextAutomationAttempt(): Promise<number>
  recordAutomationOutcome(id: string, outcome: AutomationOutcome): Promise<void>

  // Runs (with operationKey deduplication)
  createRun(run: Run): Promise<Run>
  getRun(id: string): Promise<Run | null>
  githubPermissionDenials(runId: string): Promise<Record<string, string>>
  recordGitHubPermissionDenial(runId: string, key: string, permission: string): Promise<void>
  slackChannelDenials(runId: string): Promise<Record<string, string>>
  recordSlackChannelDenial(runId: string, channel: string, denial: string): Promise<void>
  getMoyaiApiDenial(runId: string, key: string): Promise<MoyaiApiDenial | undefined>
  recordMoyaiApiDenial(runId: string, key: string, denial: MoyaiApiDenial): Promise<void>
  clearMoyaiApiDenials(runId: string): Promise<void>
  claimRunTiming(id: string, phase: "model" | "visible"): Promise<boolean>
  findRunByOperationKey(sessionId: string, operationKey: string): Promise<Run | null>
  openTurn(sessionId: string): Promise<{ run: Run; source: unknown } | undefined>
  getRunAuthor(sessionId: string, runId: string): Promise<unknown>
  listRuns(sessionId: string, options?: { unfinishedOnly?: boolean; authored?: boolean }): Promise<Run[]>
  countRunsBySession(sessionIds: string[]): Promise<Record<string, number>>
  latestRunStatuses(sessionIds: string[]): Promise<Map<string, Run["status"]>>
  hasCompletedRun(sessionId: string): Promise<boolean>
  pendingBotChatHandoff(sessionId: string, before: number): Promise<string | undefined>
  updateRun(id: string, patch: Partial<Omit<Run, "initiatorUserId" | "initiatorSource">>): Promise<Run | null>

  clearSlackPreview(sessionId: string, ts: string): Promise<void>

  // Persisted monotonic session events (for disconnect/reconnect cursors)
  appendEvent(
    sessionId: string,
    runId: string | null,
    kind: SessionEventKind,
    payload: Record<string, unknown>,
    options?: PreviewOptions,
  ): Promise<SessionEvent>
  listEvents(sessionId: string, afterSeq?: number, limit?: number, throughSeq?: number): Promise<SessionEvent[]>
  lastPublication(sessionId: string, kind: "artifact_published" | "preview_published" | "talk_turn", id: string): Promise<Record<string, unknown> | undefined>
  /** The newest publication of each file and preview these sessions made, newest first. */
  listPublications(sessionIds: string[]): Promise<Pick<SessionEvent, "sessionId" | "kind" | "payload">[]>
  /**
   * How often each of these sessions called each tool and loaded each skill on each day since `since`.
   * Days are in `timeZone`, a valid IANA zone. A call counts once, on the day and under the name
   * it was first stored with. Copied transcripts are not counted.
   */
  countToolUse(sessionIds: string[], since: Date, timeZone: string): Promise<ToolUseCount[]>
  latestAnswers(sessionIds: string[]): Promise<Map<string, string>>
  previewSessionId(id: string, ownerId: string): Promise<string | undefined>
  previewIdByName(sessionId: string, name: string): Promise<string | undefined>
  consumePreviewTicket(nonce: string, expires: number): Promise<boolean>
  /** Optional cross-process push notification when a session appends an event. */
  subscribeEvents?(sessionId: string, onNotify: () => void, onDisconnect?: () => void): () => void
  /** Optional cross-process push notification when a user's session list changes. */
  subscribeSessions?(userId: string, onNotify: () => void, onDisconnect?: () => void): () => void
  /** Whether the cross-process event push channel is currently connected. */
  isEventPushConnected?(): boolean
  copyTranscript(source: Session, targetId: string, kinds: readonly SessionEventKind[], harnessName: string): Promise<void>
  latestSwitch(sessionId: string): Promise<SessionEvent["payload"] | undefined>
  turnStart(sessionId: string, runId: string): Promise<{ seq: number; mentions: unknown; source?: unknown; uploads?: unknown; taskOrigin?: unknown; reportToParent?: unknown; background?: boolean; interactive?: boolean; userAuthored?: boolean; ownerSchedule?: boolean; othersWork?: boolean | null } | undefined>
  /** Which of these sessions have an unfinished turn whose result will wake their parent. */
  sessionsWakingParent(sessionIds: string[]): Promise<string[]>
  pendingTaskFollowup(sessionId: string): Promise<SessionEvent["payload"] | undefined>
  latestUserMessage(sessionId: string, runId: string): Promise<{ seq: number; text: string; source?: unknown } | undefined>
  recentTranscript(sessionId: string, before: number, kinds: readonly SessionEventKind[], budget: number, mode: "history" | "handoff" | "in-place-handoff"): Promise<TranscriptContext>

  // Approvals
  createApproval(approval: Approval): Promise<Approval>
  getApproval(id: string): Promise<Approval | null>
  listApprovals(sessionId?: string): Promise<Approval[]>
  listPendingApprovals(sessionIds: string[]): Promise<Approval[]>
  changeApproval(expected: Approval, session: Session, decision: ApprovalDecision): Promise<Approval | null>
  expirePendingApprovals(runId: string): Promise<void>

  // Bots
  upsertBot(bot: Bot): Promise<Bot>
  listBots(): Promise<Bot[]>
  getBot(id: string): Promise<Bot | null>
  botInUse(id: string): Promise<boolean>
  deleteBot(id: string): Promise<boolean>

  // Outcomes
  listOutcomes(ownerId?: string): Promise<Outcome[]>
  getOutcome(id: string): Promise<Outcome | null>
  upsertOutcome(outcome: Outcome): Promise<Outcome>
  deleteOutcome(id: string): Promise<boolean>
  getOutcomeData(id: string): Promise<OutcomeData | null>
  // Runs under a row lock so concurrent tool calls never drop each other's writes.
  /**
   * Changes an outcome's data under its lock. `claim` names a piece of work: `fresh` is
   * true only the first time that name is seen, and is saved together with the change.
   */
  updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string): Promise<OutcomeData | null>
  addOutcomePost(post: OutcomePost): Promise<OutcomePost>
  listOutcomePosts(outcomeId: string, limit: number, before?: string): Promise<OutcomePost[]>

  // Automations
  upsertAutomation(auto: Automation, expectedRevision?: string): Promise<Automation | null>
  listAutomations(): Promise<Automation[]>
  getAutomation(id: string): Promise<Automation | null>
  deleteAutomation(id: string): Promise<boolean>

  // Connections & webhook deduplication
  upsertConnection(conn: Connection): Promise<Connection>
  listConnections(ownerId?: string): Promise<Connection[]>
  deleteConnection(id: string): Promise<boolean>
  claimWebhookStart(key: string, owner: string): Promise<boolean>
  releaseWebhookStart(key: string, owner: string): Promise<void>
  recordWebhookDelivery(deliveryId: string, provider: string): Promise<boolean>
  hasWebhookDelivery(deliveryId: string): Promise<boolean>
  /** Release a claimed delivery whose processing failed, so the sender's retry is accepted. */
  deleteWebhookDelivery(deliveryId: string): Promise<void>

  // Pull requests opened by sessions, keyed by (lowercased repository, prNumber)
  upsertSessionPullRequest(pr: Omit<SessionPullRequest, "sessionIds" | "updatedAt">): Promise<SessionPullRequest>
  getSessionPullRequest(repository: string, prNumber: number): Promise<SessionPullRequest | null>
  updateSessionPullRequest(repository: string, prNumber: number, patch: SessionPullRequestPatch, expected?: PullRequestSnapshot): Promise<SessionPullRequest | null>
  duePullRequestCloses(now: string): Promise<SessionPullRequest[]>
  /** List tracked pull requests, optionally filtered to a set of session IDs. */
  listSessionPullRequests(sessionIds?: string[]): Promise<SessionPullRequest[]>

  // User directory. Changes that would leave no active admin throw DirectoryConflict.
  // createFirstAdmin promotes an existing row with the same id, and returns null once an admin exists.
  getUser(id: string): Promise<DirectoryUser | null>
  findUserByGrant(grantId: string): Promise<DirectoryUser | null>
  findSignInAccount(email: string): Promise<DirectoryUser | null>
  listUsers(): Promise<DirectoryUser[]>
  ensureUser(user: DirectoryUser): Promise<DirectoryUser>
  createUser(user: DirectoryUser): Promise<DirectoryUser>
  createFirstAdmin(user: DirectoryUser): Promise<DirectoryUser | null>
  updateUser(id: string, patch: UserPatch): Promise<DirectoryUser | null>
  deleteUser(id: string): Promise<boolean>
  hasActiveAdmin(): Promise<boolean>

  getSetting(key: string): Promise<StoredSetting | null>
  putSetting(key: string, value: Record<string, unknown> | null): Promise<void>
  /** Inserts only when the key is absent and returns the stored winner, so concurrent replicas converge on one value. */
  initSetting(key: string, value: Record<string, unknown>): Promise<StoredSetting>
  withSettingLock<T>(key: string, fn: (store: Store) => Promise<T>): Promise<T>
  /** Runs `fn` while admin changes to the directory wait, so its checks stay true until it returns. */
  withDirectoryLock<T>(fn: (store: Store) => Promise<T>): Promise<T>

  listSandboxPlugins(): Promise<SandboxPlugin[]>
  getSandboxPlugin(id: string): Promise<SandboxPlugin | null>
  upsertSandboxPlugin(plugin: SandboxPlugin): Promise<SandboxPlugin>
  deleteSandboxPlugin(id: string): Promise<boolean>
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString()
  return d instanceof Date ? d.toISOString() : d
}

export type SessionCommand = {
  id: string
  sessionId: string
  runId: string
  kind: "turn" | "approval" | "interrupt"
}

export type DeliveredTurn = SessionCommand & { workflowRunId: string | null }

const SESSION_EVENTS_CHANNEL = "moyai_session_events"
const SESSION_COMMANDS_CHANNEL = "moyai_session_commands"
const USER_SESSIONS_CHANNEL = "moyai_user_sessions"
const LISTENER_MIN_BACKOFF_MS = 500
const LISTENER_MAX_BACKOFF_MS = 10_000
const LISTENER_PROBE_TIMEOUT_MS = 2_000

type TurnRecoveryCandidate = { id: string; sessionId: string; seq: string }

const recoverableTurn = sql`
  c.kind = 'turn' AND c.delivered AND NOT c.submitted AND r.finished_at IS NULL
  AND COALESCE(c.delivered_at, r.started_at) <= now() - interval '10 seconds'
  AND NOT EXISTS (
    SELECT 1 FROM session_commands earlier JOIN runs prior ON prior.id = earlier.run_id
    WHERE earlier.session_id = c.session_id AND earlier.kind = 'turn' AND earlier.seq < c.seq
      AND prior.finished_at IS NULL
  )`

// Pull requests any of these sessions published. Each row's few publishers are looked up in the list,
// which Postgres hashes once: `session_ids && list` would unpack the whole list again for every row.
function publishedBy(sessionIds: string[]) {
  const ids = sql.param(sessionIds)
  return sql`(session_pull_requests.session_id = ANY(${ids}::text[]) OR EXISTS (
    SELECT 1 FROM unnest(session_pull_requests.session_ids) AS publisher WHERE publisher = ANY(${ids}::text[])))`
}

function commandDispatchLock(sessionId: string) {
  return sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`moyai:session-command:${sessionId}`}, 0)) AS locked`
}

// One statement per implicit transaction: a single multi-statement batch holds every
// acquired lock until the batch ends, and its ALTER TABLE statements deadlock against
// transactions that already hold a lock on a later table and then read an earlier one
// (withTaskLock -> findTask on bots/sessions, checkpoint sweeps on archives/sessions).
// The advisory lock serializes replicas bootstrapping the same database.
async function bootstrapSchema(pool: pg.Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended('moyai:schema-bootstrap', 0))")
    for (const statement of BOOTSTRAP_STATEMENTS) await client.query(statement)
  } finally {
    // Discard the connection; closing it also releases the session advisory lock.
    client.release(true)
  }
}

// pg reports a connection the server ended while it sat idle (a failover, a restart, an
// administrator terminating it) as "error" on the pool, after dropping that connection. With no
// listener Node throws it as an uncaught exception and the server exits.
function warnIdleConnectionError(error: Error): void {
  console.warn("Database connection failed:", error.message)
}

export class PostgresStore implements Store {
  readonly attachments: PostgresAttachments
  readonly media: PostgresMedia
  private pool: pg.Pool
  private db: NodePgDatabase<Record<string, unknown>>
  private readonly transactional: boolean
  private readonly eventListeners = new Map<string, Set<() => void>>()
  private readonly sessionListListeners = new Map<string, Set<() => void>>()
  private readonly eventDisconnectListeners = new Set<() => void>()
  private readonly commandListeners = new Set<() => void>()
  private listenerClient: pg.PoolClient | null = null
  private listenerReady = false
  private listenerStarting: Promise<void> | null = null
  private listenerReconnectTimer: NodeJS.Timeout | null = null
  private listenerBackoffMs = LISTENER_MIN_BACKOFF_MS
  private closed = false

  constructor(
    connection: string | pg.Pool,
    db?: NodePgDatabase<Record<string, unknown>>,
    private readonly commitCallbacks?: Array<() => void>,
  ) {
    this.pool = typeof connection === "string" ? new pg.Pool({ connectionString: connection, max: 10 }) : connection
    if (!this.pool.listeners("error").includes(warnIdleConnectionError)) this.pool.on("error", warnIdleConnectionError)
    this.db = db ?? drizzle(this.pool)
    this.transactional = db !== undefined
    this.attachments = new PostgresAttachments(this.pool, this.db)
    this.media = new PostgresMedia(this.pool)
  }

  private readonly slices = new Map<object, object>()

  slice<T extends SliceMethods<T>>(slice: StoreSlice<T>): T {
    let instance = this.slices.get(slice)
    if (!instance) this.slices.set(slice, instance = slice.postgres(this.db))
    return instance as T
  }

  warmSlots(pool: string) {
    return new PostgresWarmSlots(this.pool, pool)
  }

  afterCommit(callback: () => void): void {
    if (this.commitCallbacks) this.commitCallbacks.push(callback)
    else callback()
  }

  private async transaction<T>(fn: (store: PostgresStore, db: PostgresStore["db"]) => Promise<T>): Promise<T> {
    const callbacks: Array<() => void> = []
    const result = await this.db.transaction(tx => fn(new PostgresStore(this.pool, tx, callbacks), tx))
    for (const callback of callbacks) this.afterCommit(callback)
    return result
  }

  // Use the same lock order as changeApproval. Network operations stay outside
  // this transaction so an idle agent never occupies a database connection.
  async withSession<T>(id: string, fn: (tx: PostgresStore, session: Session) => Promise<T>): Promise<T> {
    return this.transaction(async (store, tx) => {
      const [row] = await tx.select().from(sessionsTable).where(eq(sessionsTable.id, id)).for("update")
      if (!row) throw new SessionNotFound(id)
      return fn(store, mapSession(row))
    })
  }

  async withTaskLock<T>(botId: string | null, automationId: string | null, fn: (store: Store) => Promise<T>): Promise<T> {
    return this.transaction(async (store, tx) => {
      if (automationId) await tx.execute(sql`SELECT id FROM automations WHERE id = ${automationId} FOR UPDATE`)
      if (botId) await tx.execute(sql`SELECT id FROM bots WHERE id = ${botId} FOR UPDATE`)
      return fn(store)
    })
  }

  async findTask(key: string): Promise<Session | null> {
    const [row] = await this.db.select().from(sessionsTable).where(eq(sessionsTable.taskKey, key))
    return row ? mapSession(row) : null
  }

  async countTasks(scope: { botId: string } | { automationId: string }) {
    const filter = "botId" in scope ? sql`s.bot_id = ${scope.botId}` : sql`s.automation_id = ${scope.automationId}`
    const result = await this.db.execute(sql`SELECT count(*) FROM sessions s
      JOIN runs r ON r.session_id = s.id AND r.operation_key = s.task_key
      WHERE s.task_key IS NOT NULL AND r.finished_at IS NULL AND ${filter}`)
    return Number(result.rows[0].count)
  }

  async automationRunStatuses(automationId: string): Promise<Record<string, RunStatus>> {
    const rows = await this.db.select({ sessionId: runsTable.sessionId, status: runsTable.status }).from(sessionsTable)
      .innerJoin(runsTable, and(eq(runsTable.sessionId, sessionsTable.id), eq(runsTable.operationKey, sessionsTable.taskKey)))
      .where(eq(sessionsTable.automationId, automationId))
    return Object.fromEntries(rows.map(row => [row.sessionId, row.status as RunStatus]))
  }

  async noteAutomationRun(id: string) {
    await this.db.update(automationsTable).set({ lastRunAt: new Date() }).where(eq(automationsTable.id, id))
  }

  async nextAutomationAttempt() {
    const result = await this.db.execute(sql`SELECT nextval('automation_attempt_seq') AS attempt`)
    return Number(result.rows[0].attempt)
  }

  async recordAutomationOutcome(id: string, outcome: AutomationOutcome) {
    const patch: Partial<typeof automationsTable.$inferInsert> = {
      lastRunStatus: outcome.lastRunStatus,
      lastRunError: outcome.lastRunError ?? null,
    }
    if (outcome.lastRunAt !== undefined) patch.lastRunAt = new Date(outcome.lastRunAt)
    if (outcome.lastRunSessionId !== undefined) patch.lastRunSessionId = outcome.lastRunSessionId
    // The lock orders admitted sessions. A slow earlier request can start
    // after a newer one failed, so keep that failure alongside the live run.
    if (outcome.lastRunStatus === "running" && outcome.lastRunSessionId && outcome.attempt !== undefined) {
      await this.db.update(automationsTable).set({
        ...patch,
        lastAttempt: sql`greatest(last_attempt, ${outcome.attempt})`,
        lastStartError: sql`CASE WHEN last_attempt > ${outcome.attempt}
          THEN coalesce(last_start_error, CASE WHEN last_run_session_id IS NULL AND last_run_status IN ('failed', 'auth_required')
            THEN last_run_error END) END`,
      }).where(eq(automationsTable.id, id))
      return
    }
    // A completion belongs to its session. A new attempt supersedes only
    // older attempts, even when workers finish in the opposite order.
    if (!outcome.expectedSessionId) {
      patch.lastAttempt = outcome.attempt ?? await this.nextAutomationAttempt()
      patch.lastStartError = outcome.lastStartError ?? null
    }
    await this.db.update(automationsTable).set(patch).where(and(
      eq(automationsTable.id, id),
      outcome.expectedSessionId
        ? eq(automationsTable.lastRunSessionId, outcome.expectedSessionId)
        : sql`last_attempt < ${patch.lastAttempt}`,
    ))
  }

  async enqueue(
    command: SessionCommand,
    userId: string,
    teamId: string | null,
    interactive = false,
    traceparent: string | null = null,
    tracestate: string | null = null,
    loginRevision?: string,
    queuedLoginRevision?: string,
  ) {
    await this.db.execute(sql`INSERT INTO session_commands (id, session_id, run_id, kind, user_id, team_id, interactive, traceparent, tracestate, login_revision, queued_login_revision)
      VALUES (${command.id}, ${command.sessionId}, ${command.runId}, ${command.kind}, ${userId}, ${teamId}, ${interactive}, ${traceparent}, ${tracestate}, ${loginRevision ?? null}, ${queuedLoginRevision ?? null})
      ON CONFLICT (id) DO NOTHING RETURNING pg_notify(${SESSION_COMMANDS_CHANNEL}, '')`)
  }

  async pendingCommands(limit = 50): Promise<SessionCommand[]> {
    // Never let a second relay deliver a later command before the first is acknowledged.
    const result = await this.db.execute(sql`SELECT id, "sessionId", "runId", kind FROM (
      SELECT DISTINCT ON (session_id) id, session_id AS "sessionId", run_id AS "runId", kind, seq
      FROM session_commands WHERE NOT delivered ORDER BY session_id, seq
    ) pending ORDER BY seq LIMIT ${limit}`)
    return result.rows as SessionCommand[]
  }

  async hasCommand(command: SessionCommand) {
    const result = await this.db.execute(sql`SELECT 1 FROM session_commands
      WHERE id = ${command.id} AND run_id = ${command.runId} AND session_id = ${command.sessionId} AND kind = ${command.kind}`)
    return result.rows.length === 1
  }

  async hasSubmittedWorkflowTurn(command: DeliveredTurn) {
    const result = await this.db.execute(sql`SELECT 1 FROM session_commands
      WHERE id = ${command.id} AND run_id = ${command.runId} AND session_id = ${command.sessionId}
        AND kind = 'turn' AND delivered AND submitted
        AND workflow_run_id IS NOT DISTINCT FROM ${command.workflowRunId}`)
    return result.rows.length === 1
  }

  async getCommandTrace(command: SessionCommand): Promise<{ traceparent: string | null; tracestate: string | null } | null> {
    const result = await this.db.execute(sql`SELECT traceparent, tracestate FROM session_commands
      WHERE id = ${command.id} AND run_id = ${command.runId} AND session_id = ${command.sessionId} AND kind = ${command.kind}`)
    const row = result.rows[0] as { traceparent: string | null; tracestate: string | null } | undefined
    return row ? { traceparent: row.traceparent ?? null, tracestate: row.tracestate ?? null } : null
  }

  async countBoundSandboxes() {
    const result = await this.db.execute(sql`SELECT count(*) FROM sessions WHERE sandbox_id IS NOT NULL`)
    return Number(result.rows[0].count)
  }

  async spendRequestBudget(subject: string, bucket: string, max: number, now?: Date): Promise<number | null> {
    const at = now?.toISOString() ?? null
    const { rows } = await this.db.execute(sql`
      WITH tick AS (
        SELECT date_trunc('minute', COALESCE(${at}::timestamptz, statement_timestamp())) AS window_start
      ), spent AS (
        INSERT INTO request_budgets (subject, bucket, window_start, used)
        SELECT ${subject}, ${bucket}, window_start, 1 FROM tick
        ON CONFLICT (subject, bucket) DO UPDATE SET
          used = CASE WHEN request_budgets.window_start < excluded.window_start THEN 1 ELSE request_budgets.used + 1 END,
          window_start = excluded.window_start
        WHERE request_budgets.window_start < excluded.window_start
          OR (request_budgets.window_start = excluded.window_start AND request_budgets.used < ${max})
        RETURNING 1
      )
      SELECT CASE WHEN EXISTS (SELECT 1 FROM spent) THEN NULL
        ELSE greatest(1, ceil(extract(epoch FROM window_start + interval '1 minute' - COALESCE(${at}::timestamptz, clock_timestamp()))))::int
        END AS retry_after FROM tick
    `)
    return rows[0].retry_after as number | null
  }

  async pruneRequestBudgets(): Promise<void> {
    await this.db.execute(sql`
      DELETE FROM request_budgets WHERE (subject, bucket) IN (
        SELECT subject, bucket FROM request_budgets
        WHERE window_start < now() - interval '10 minutes'
        ORDER BY window_start LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
    `)
  }

  async dispatchCommand(command: SessionCommand, send: (command: SessionCommand, allowWorkflowStart: boolean, seq: string) => Promise<string | void>) {
    return this.db.transaction(async tx => {
      if (!(await tx.execute(commandDispatchLock(command.sessionId))).rows[0]?.locked) return false
      const result = await tx.execute<{ allowWorkflowStart: boolean; seq: string }>(sql`SELECT c.seq::text AS seq, NOT EXISTS (
          SELECT 1 FROM session_commands earlier JOIN runs prior ON prior.id = earlier.run_id
          WHERE earlier.session_id = c.session_id AND earlier.seq < c.seq
            AND earlier.kind = 'turn' AND earlier.delivered AND NOT earlier.submitted AND prior.finished_at IS NULL
        ) AS "allowWorkflowStart" FROM session_commands c
        WHERE c.id = ${command.id} AND NOT c.delivered AND NOT EXISTS (
          SELECT 1 FROM session_commands earlier
          WHERE earlier.session_id = c.session_id AND NOT earlier.delivered AND earlier.seq < c.seq
        ) FOR UPDATE OF c SKIP LOCKED`)
      const [pending] = result.rows
      if (!pending) return false
      const workflowRunId = await send(command, pending.allowWorkflowStart, pending.seq)
      await tx.execute(sql`UPDATE session_commands SET delivered = true, workflow_run_id = ${workflowRunId ?? null},
        delivered_at = clock_timestamp(), reconcile_after = NULL WHERE id = ${command.id}`)
      return true
    })
  }

  async leaseDeliveredTurns(limit: number): Promise<DeliveredTurn[]> {
    const { rows } = await this.db.execute(sql`
      WITH candidates AS (
        SELECT id FROM session_commands
        WHERE delivered AND submitted AND kind = 'turn' AND (reconcile_after IS NULL OR reconcile_after <= now())
        ORDER BY reconcile_after NULLS FIRST, seq LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE session_commands c SET reconcile_after = now() + interval '30 seconds'
      FROM candidates WHERE c.id = candidates.id
      RETURNING c.id, c.session_id AS "sessionId", c.run_id AS "runId", c.kind, c.workflow_run_id AS "workflowRunId"
    `)
    return rows as DeliveredTurn[]
  }

  async advanceDeliveredTurnWorkflow(command: DeliveredTurn, successorRunId: string): Promise<boolean> {
    const { rows } = await this.db.execute(sql`
      UPDATE session_commands SET workflow_run_id = ${successorRunId}
      WHERE id = ${command.id} AND delivered AND submitted AND kind = 'turn'
        AND workflow_run_id IS NOT DISTINCT FROM ${command.workflowRunId}
      RETURNING id
    `)
    return rows.length > 0
  }

  async reconcileSessionStatusFromNewestRun(sessionId: string) {
    const result = await this.db.execute(sql`
      WITH latest AS (
        SELECT r.status FROM runs r
        WHERE r.session_id = ${sessionId}
        ORDER BY r.started_at DESC, (
          SELECT min(e.seq) FROM session_events e
          WHERE e.session_id = r.session_id AND e.run_id = r.id AND e.kind = 'user_message'
        ) DESC NULLS LAST, r.id DESC
        LIMIT 1
      )
      UPDATE sessions
      SET status = CASE WHEN latest.status = 'failed' THEN 'failed' ELSE 'idle' END,
      updated_at = now()
      FROM latest
      WHERE sessions.id = ${sessionId}
        AND sessions.status IN ('allocating', 'running', 'waiting_approval')
        AND NOT EXISTS (
          SELECT 1 FROM runs WHERE session_id = ${sessionId} AND finished_at IS NULL
        )
      RETURNING sessions.user_id AS "userId"
    `)
    const userId = (result.rows[0] as { userId?: string } | undefined)?.userId
    if (userId) await this.notifyUserSessions(this.db, userId)
  }

  async turnRecoveryCandidates(afterSeq: string, limit: number): Promise<TurnRecoveryCandidate[]> {
    const result = await this.db.execute(sql`
      SELECT c.id, c.session_id AS "sessionId", c.seq::text AS seq
      FROM session_commands c JOIN runs r ON r.id = c.run_id
      WHERE c.seq > ${afterSeq}::bigint AND ${recoverableTurn}
      ORDER BY c.seq LIMIT ${limit}`)
    return result.rows as TurnRecoveryCandidate[]
  }

  async requeueLostTurns(candidate: TurnRecoveryCandidate, workflowNeedsRestart: (id: string) => Promise<boolean>) {
    await this.db.transaction(async tx => {
      if (!(await tx.execute(commandDispatchLock(candidate.sessionId))).rows[0]?.locked) return
      if (!await workflowNeedsRestart(candidate.sessionId)) return
      const session = await tx.execute(sql`SELECT id FROM sessions WHERE id = ${candidate.sessionId} FOR UPDATE SKIP LOCKED`)
      if (!session.rows.length) return
      const eligible = await tx.execute(sql`
        SELECT c.id FROM session_commands c JOIN runs r ON r.id = c.run_id
        WHERE c.id = ${candidate.id} AND c.session_id = ${candidate.sessionId} AND ${recoverableTurn}`)
      if (!eligible.rows.length) return
      await tx.execute(sql`
        WITH replayed_turns AS (
          SELECT c.id, c.run_id FROM session_commands c JOIN runs r ON r.id = c.run_id
          WHERE c.session_id = ${candidate.sessionId} AND c.kind = 'turn' AND c.delivered AND NOT c.submitted
            AND r.finished_at IS NULL
        ), requeued AS (
          UPDATE session_commands c SET delivered = false, delivered_at = NULL, worker_id = NULL,
            workflow_run_id = NULL, reconcile_after = NULL
          FROM replayed_turns t WHERE c.run_id = t.run_id AND c.delivered
            AND (c.id = t.id OR c.kind IN ('approval', 'interrupt'))
          RETURNING c.id
        )
        SELECT pg_notify(${SESSION_COMMANDS_CHANNEL}, '') WHERE EXISTS (SELECT 1 FROM requeued)`)
    })
  }

  async hasUnfinishedRun(sessionId: string) {
    const result = await this.db.execute(sql`SELECT 1 FROM runs WHERE session_id = ${sessionId} AND finished_at IS NULL LIMIT 1`)
    return result.rows.length > 0
  }

  private async notifyUserSessions(db: typeof this.db, userId: string): Promise<void> {
    if (!this.transactional && db === this.db) {
      await db.execute(sql`SELECT pg_notify(${USER_SESSIONS_CHANNEL}, ${userId})`).catch(() => {})
      return
    }
    await db.execute(sql`SELECT pg_notify(${USER_SESSIONS_CHANNEL}, ${userId})`)
  }

  async touchSession(sessionId: string) {
    const result = await this.db.execute(sql`UPDATE sessions SET updated_at = now() WHERE id = ${sessionId} RETURNING user_id`)
    const userId = result.rows[0]?.user_id
    if (typeof userId === "string") await this.notifyUserSessions(this.db, userId)
  }

  async abandonedQueuedTaskFollowups() {
    const rows = await this.db.select({
      run: runsTable, userId: sessionsTable.userId, teamId: sessionsTable.teamId,
      // An interactive wake recorded its grant on its queued message; recovery
      // must redispatch it with the same access it was admitted with.
      interactive: sql<boolean>`EXISTS (SELECT 1 FROM session_events e
        WHERE e.session_id = runs.session_id AND e.run_id = runs.id
          AND e.kind = 'user_message' AND e.payload->>'interactive' = 'true')`,
    })
      .from(runsTable).innerJoin(sessionsTable, eq(runsTable.sessionId, sessionsTable.id))
      .where(sql`runs.finished_at IS NULL AND (starts_with(runs.operation_key, ${taskFollowupPrefix}) OR starts_with(runs.operation_key, ${wakePrefix}))
        AND (runs.status = 'queued' OR (runs.status = 'running' AND runs.trace_id IS NULL))
        AND sessions.updated_at < now() - interval '2 minutes'`)
    return rows.map(({ run, userId, teamId, interactive }) => ({ run: mapRun(run), actor: { userId, teamId, interactive: interactive === true } }))
  }

  async claimQueuedTaskFollowup(run: Run, traceId: string) {
    return this.withSession(run.sessionId, async tx => {
      const claimed = await tx.db.execute(sql`
        UPDATE runs r SET status = 'running', trace_id = ${traceId}
        FROM sessions s
        WHERE r.id = ${run.id} AND r.session_id = s.id AND s.id = ${run.sessionId} AND r.finished_at IS NULL
          AND (${unstartedTaskFollowup}) AND (r.status = 'queued' OR s.updated_at < now() - interval '2 minutes')
        RETURNING r.id
      `)
      if (!claimed.rows.length) return false
      await tx.touchSession(run.sessionId)
      return true
    })
  }

  async recoverAbandonedRuns(sessionId?: string, onRecovered?: (
    store: PostgresStore, session: Session, runs: Pick<Run, "id" | "sessionId" | "harnessId" | "modelId" | "traceId">[],
  ) => Promise<void>) {
    const sessionIds = sessionId ? [sessionId] : (await this.db.execute<{ id: string }>(sql`
      SELECT DISTINCT s.id FROM sessions s JOIN runs r ON r.session_id = s.id
      WHERE s.updated_at < now() - interval '2 minutes'
        AND r.finished_at IS NULL AND (${unstartedTaskFollowup}) IS NOT TRUE
    `)).rows.map(row => row.id)
    for (const id of sessionIds) {
      await this.transaction(async (recoveryStore, tx) => {
        const locked = await tx.execute(sql`
          SELECT id FROM sessions WHERE id = ${id} AND updated_at < now() - interval '2 minutes' FOR UPDATE
        `)
        if (!locked.rows.length) return
        const { rows } = await tx.execute<Pick<Run, "id" | "sessionId" | "harnessId" | "modelId" | "traceId">>(sql`
          UPDATE runs r
          SET status = 'failed', error = COALESCE(r.error, 'Interrupted by server restart'), finished_at = now(), moyai_api_denials = '{}'::jsonb
          WHERE r.session_id = ${id} AND r.finished_at IS NULL AND (${unstartedTaskFollowup}) IS NOT TRUE
          RETURNING r.id, r.session_id AS "sessionId", r.harness_id AS "harnessId", r.model_id AS "modelId", r.trace_id AS "traceId"
        `)
        if (!rows.length) return
        for (const { id: runId } of rows) {
          await recoveryStore.appendEvent(id, runId, "error", { message: "Interrupted by server restart", status: "failed" })
        }
        // These runs finished without updateRun, which is what clears the step a sidebar row names.
        await tx.execute(sql`
          UPDATE sessions SET activity = NULL, activity_run_id = NULL
          WHERE id = ${id} AND activity_run_id IN (${sql.join(rows.map(run => sql`${run.id}`), sql`, `)})
        `)
        const updated = await tx.execute(sql`
          UPDATE sessions SET status = 'failed', updated_at = now()
          WHERE id = ${id} AND status IN ('queued', 'starting', 'running', 'waiting_approval')
          RETURNING user_id
        `)
        const userId = updated.rows[0]?.user_id
        if (typeof userId === "string") await this.notifyUserSessions(tx, userId)
        if (onRecovered) {
          const session = await recoveryStore.getSession(id)
          if (session) await onRecovered(recoveryStore, session, rows)
        }
      })
    }
  }

  async claimTurn(runId: string, workerId: string, relayExpiresAt?: number) {
    const result = await this.db.execute(sql`UPDATE session_commands SET worker_id = ${workerId}
      WHERE id = ${runId} AND kind = 'turn'
      RETURNING user_id AS "userId", team_id AS "teamId", interactive, login_revision AS "loginRevision", queued_login_revision AS "queuedLoginRevision",
        submitted, restore, turn_admission_scope AS "turnAdmissionScope", runner_cursor AS cursor, traceparent, tracestate`)
    if (result.rows.length && relayExpiresAt !== undefined) {
      await this.db.execute(sql`UPDATE runs SET relay_activity_expires_at = ${new Date(relayExpiresAt).toISOString()} WHERE id = ${runId}`)
    }
    return result.rows[0] as {
      userId: string
      teamId: string | null
      interactive: boolean
      loginRevision: string | null
      queuedLoginRevision: string | null
      submitted: boolean
      restore: boolean
      turnAdmissionScope: string | null
      cursor: number
      traceparent: string | null
      tracestate: string | null
    } | undefined
  }

  async ownsTurn(runId: string, workerId: string) {
    const result = await this.db.execute(sql`SELECT 1 FROM session_commands WHERE id = ${runId} AND worker_id = ${workerId}`)
    return result.rows.length === 1
  }

  async getTurnRelayExpiry(runId: string): Promise<number> {
    const result = await this.db.execute(sql`SELECT EXTRACT(EPOCH FROM relay_activity_expires_at) * 1000 AS expires
      FROM runs WHERE id = ${runId}`)
    return Number(result.rows[0]?.expires ?? 0)
  }

  async needRestore(runId: string) {
    await this.db.execute(sql`UPDATE session_commands SET restore = true WHERE id = ${runId}`)
  }

  async hasDeliveredInterrupt(runId: string) {
    const result = await this.db.execute(sql`SELECT 1 FROM session_commands
      WHERE run_id = ${runId} AND kind = 'interrupt' AND delivered LIMIT 1`)
    return result.rows.length > 0
  }

  async markSubmitted(runId: string, turnAdmissionScope: string | null, restore: boolean) {
    await this.db.execute(sql`UPDATE session_commands
      SET submitted = true, turn_admission_scope = ${turnAdmissionScope}, restore = ${restore}
      WHERE id = ${runId}`)
  }

  async recordAdmissionFailure(runId: string): Promise<number> {
    const result = await this.db.execute(sql`UPDATE session_commands SET admission_failures = admission_failures + 1
      WHERE id = ${runId} RETURNING admission_failures`)
    return Number(result.rows[0]!.admission_failures)
  }

  async advanceCursor(runId: string) {
    await this.db.execute(sql`UPDATE session_commands SET runner_cursor = runner_cursor + 1 WHERE id = ${runId}`)
  }

  async finishTurn(runId: string) {
    await this.db.execute(sql`DELETE FROM session_commands WHERE run_id = ${runId}`)
  }

  async init(): Promise<void> {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 15; attempt++) {
      try {
        await bootstrapSchema(this.pool)
        return
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, Math.min(2000, attempt * 500)))
      }
    }
    throw lastErr
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.listenerReconnectTimer) {
      clearTimeout(this.listenerReconnectTimer)
      this.listenerReconnectTimer = null
    }
    this.listenerReady = false
    const client = this.listenerClient
    this.listenerClient = null
    if (client) {
      client.removeAllListeners("notification")
      client.removeAllListeners("error")
      client.removeAllListeners("end")
      client.release(true)
    }
    if (this.listenerStarting) {
      await this.listenerStarting.catch(() => {})
    }
    this.eventListeners.clear()
    this.sessionListListeners.clear()
    this.eventDisconnectListeners.clear()
    this.commandListeners.clear()
    await this.pool.end()
  }

  isEventPushConnected(): boolean {
    return this.listenerReady
  }

  subscribeCommands(onNotify: () => void): () => void {
    this.commandListeners.add(onNotify)
    this.ensureEventListener()
    return () => { this.commandListeners.delete(onNotify) }
  }

  subscribeEvents(sessionId: string, onNotify: () => void, onDisconnect?: () => void): () => void {
    let listeners = this.eventListeners.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.eventListeners.set(sessionId, listeners)
    }
    listeners.add(onNotify)
    if (onDisconnect) this.eventDisconnectListeners.add(onDisconnect)
    this.ensureEventListener()
    return () => {
      if (onDisconnect) this.eventDisconnectListeners.delete(onDisconnect)
      const current = this.eventListeners.get(sessionId)
      if (!current) return
      current.delete(onNotify)
      if (current.size === 0) this.eventListeners.delete(sessionId)
    }
  }

  subscribeSessions(userId: string, onNotify: () => void, onDisconnect?: () => void): () => void {
    let listeners = this.sessionListListeners.get(userId)
    if (!listeners) {
      listeners = new Set()
      this.sessionListListeners.set(userId, listeners)
    }
    listeners.add(onNotify)
    if (onDisconnect) this.eventDisconnectListeners.add(onDisconnect)
    this.ensureEventListener()
    return () => {
      if (onDisconnect) this.eventDisconnectListeners.delete(onDisconnect)
      const current = this.sessionListListeners.get(userId)
      if (!current) return
      current.delete(onNotify)
      if (current.size === 0) this.sessionListListeners.delete(userId)
    }
  }

  private notifyAllListeners(): void {
    for (const fn of this.commandListeners) fn()
    for (const listeners of this.eventListeners.values()) {
      for (const fn of [...listeners]) fn()
    }
    for (const listeners of this.sessionListListeners.values()) {
      for (const fn of [...listeners]) fn()
    }
  }

  private ensureEventListener(): void {
    if (this.pool.options.max === 1 || this.closed || this.listenerClient || this.listenerStarting || this.listenerReconnectTimer) return
    this.listenerStarting = (async () => {
      let client: pg.PoolClient | null = null
      try {
        client = await this.pool.connect()
        if (this.closed) {
          client.release(true)
          return
        }
        const activeClient = client
        const handleDisconnect = () => {
          if (this.listenerClient !== activeClient) return
          this.listenerClient = null
          this.listenerReady = false
          activeClient.removeAllListeners("notification")
          activeClient.removeAllListeners("error")
          activeClient.removeAllListeners("end")
          activeClient.release(true)
          this.scheduleListenerReconnect()
          for (const onDisconnect of [...this.eventDisconnectListeners]) onDisconnect()
        }
        activeClient.on("notification", (msg) => {
          if (msg.channel === SESSION_COMMANDS_CHANNEL) {
            for (const fn of this.commandListeners) fn()
            return
          }
          if (msg.channel === USER_SESSIONS_CHANNEL && msg.payload) {
            const listeners = this.sessionListListeners.get(msg.payload)
            if (!listeners) return
            for (const fn of [...listeners]) fn()
            return
          }
          if (msg.channel !== SESSION_EVENTS_CHANNEL || !msg.payload) return
          const listeners = this.eventListeners.get(msg.payload)
          if (!listeners) return
          for (const fn of [...listeners]) fn()
        })
        activeClient.on("error", handleDisconnect)
        activeClient.on("end", handleDisconnect)
        await activeClient.query(`LISTEN ${SESSION_EVENTS_CHANNEL}; LISTEN ${SESSION_COMMANDS_CHANNEL}; LISTEN ${USER_SESSIONS_CHANNEL}`)
        // Verify persistent notification delivery across a pooled connection.
        // Behind a transaction-mode pooler, LISTEN can succeed without retaining
        // a session subscription; fail the probe so watchEvents keeps 500ms polling.
        const probe = `__probe__:${randomUUID()}`
        const probeArrived = await new Promise<boolean>((resolve) => {
          // The probe is opportunistic: do not queue behind application queries.
          if (!this.pool.idleCount && this.pool.totalCount >= (this.pool.options.max ?? 10)) {
            resolve(false)
            return
          }
          const finish = (ok: boolean) => {
            clearTimeout(timer)
            activeClient.off("notification", onProbe)
            resolve(ok)
          }
          const timer = setTimeout(() => finish(false), LISTENER_PROBE_TIMEOUT_MS)
          const onProbe = (msg: pg.Notification) => {
            if (msg.channel === SESSION_EVENTS_CHANNEL && msg.payload === probe) finish(true)
          }
          activeClient.on("notification", onProbe)
          void this.pool.query(`
            SELECT pg_notify($1, $2)
            WHERE $1 NOT IN (SELECT pg_listening_channels())
          `, [SESSION_EVENTS_CHANNEL, probe]).then(result => {
            if (result.rowCount === 0) finish(false)
          }).catch(() => finish(false))
        })
        if (this.closed || !probeArrived) {
          activeClient.removeAllListeners("notification")
          activeClient.removeAllListeners("error")
          activeClient.removeAllListeners("end")
          activeClient.release(true)
          this.listenerReady = false
          if (!this.closed) this.scheduleListenerReconnect()
          return
        }
        this.listenerClient = activeClient
        this.listenerReady = true
        this.listenerBackoffMs = LISTENER_MIN_BACKOFF_MS
        // Catch up any events committed while the listener was connecting or reconnecting.
        this.notifyAllListeners()
      } catch {
        if (client && this.listenerClient !== client) {
          client.removeAllListeners("notification")
          client.removeAllListeners("error")
          client.removeAllListeners("end")
          client.release(true)
        }
        this.listenerReady = false
        this.scheduleListenerReconnect()
      } finally {
        this.listenerStarting = null
      }
    })()
  }

  private hasListeners(): boolean {
    return this.eventListeners.size > 0 || this.sessionListListeners.size > 0 || this.commandListeners.size > 0
  }

  private scheduleListenerReconnect(): void {
    if (this.closed || this.listenerReconnectTimer || !this.hasListeners()) return
    const delay = this.listenerBackoffMs
    this.listenerBackoffMs = Math.min(LISTENER_MAX_BACKOFF_MS, this.listenerBackoffMs * 2)
    this.listenerReconnectTimer = setTimeout(() => {
      this.listenerReconnectTimer = null
      if (!this.closed && this.hasListeners()) this.ensureEventListener()
    }, delay)
    this.listenerReconnectTimer.unref()
  }

  async getGatewayGrant(userId: string): Promise<string | null> {
    const result = await this.pool.query("SELECT encrypted FROM gateway_grants WHERE user_id = $1", [userId])
    return result.rows[0]?.encrypted ?? null
  }

  async listGatewayGrants(prefix: string, suffix = ""): Promise<{ key: string; encrypted: string }[]> {
    const escape = (part: string) => part.replace(/[\\%_]/g, "\\$&")
    const pattern = `${escape(prefix)}%${escape(suffix)}`
    const result = await this.db.execute(sql`SELECT user_id, encrypted FROM gateway_grants WHERE user_id LIKE ${pattern}`)
    return result.rows.map(row => ({ key: row.user_id as string, encrypted: row.encrypted as string }))
  }

  async updateGatewayGrant(userId: string, update: GrantUpdate): Promise<void> {
    await this.transaction(async (store, tx) => {
      // Lock even when a first login hasn't created the row yet.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`)
      const result = await tx.execute(sql`SELECT encrypted FROM gateway_grants WHERE user_id = ${userId}`)
      const previous = (result.rows[0]?.encrypted as string | undefined) ?? null
      const next = await update(previous, store)
      if (next === previous) return
      if (next === null) {
        await tx.execute(sql`DELETE FROM gateway_grants WHERE user_id = ${userId}`)
      } else {
        await tx.execute(sql`INSERT INTO gateway_grants (user_id, encrypted) VALUES (${userId}, ${next})
          ON CONFLICT (user_id) DO UPDATE SET encrypted = EXCLUDED.encrypted`)
      }
    })
  }

  async sessionWakes(query: WakeQuery) {
    const where = "sessionId" in query ? sql`session_id = ${query.sessionId}`
      : "userId" in query ? sql`payload->>'userId' = ${query.userId}`
      : "pullRequest" in query ? sql`pull_request = ${query.pullRequest}`
      : "ciRepository" in query ? sql`split_part(pull_request, '#', 1) = ${query.ciRepository} AND payload->'watch'->>'event' = 'ci_completed'`
      : sql`due_at <= ${query.due}`
    const { rows } = await this.db.execute<{ payload: SessionWake }>(
      sql`SELECT payload FROM session_wakeups WHERE ${where} ORDER BY due_at, id`)
    return rows.map(row => row.payload)
  }

  async saveWake(wake: SessionWake) {
    const pr = wake.watch ? `${wake.watch.repository}#${wake.watch.prNumber}` : null
    await this.db.execute(sql`INSERT INTO session_wakeups(id, session_id, due_at, pull_request, payload)
      VALUES (${wake.id}, ${wake.sessionId}, ${wake.dueAt}, ${pr}, ${JSON.stringify(wake)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET due_at = excluded.due_at, payload = excluded.payload
      WHERE session_wakeups.session_id = excluded.session_id`)
  }

  async removeWake(sessionId: string, id: string) {
    await this.db.execute(sql`DELETE FROM session_wakeups WHERE id = ${id} AND session_id = ${sessionId}`)
  }

  async sessionGoal(sessionId: string) {
    const { rows } = await this.db.execute<{ payload: Goal }>(
      sql`SELECT payload FROM session_goals WHERE session_id = ${sessionId}`)
    return rows[0]?.payload ?? null
  }

  async saveGoal(goal: Goal) {
    await this.db.execute(sql`INSERT INTO session_goals(session_id, state, payload)
      VALUES (${goal.sessionId}, ${goal.state}, ${JSON.stringify(goal)}::jsonb)
      ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, payload = excluded.payload`)
  }

  async removeGoal(sessionId: string) {
    await this.db.execute(sql`DELETE FROM session_goals WHERE session_id = ${sessionId}`)
  }

  async listGoals(states: GoalState[]) {
    if (!states.length) return []
    const { rows } = await this.db.execute<{ payload: Goal }>(
      sql`SELECT payload FROM session_goals WHERE state IN (${sql.join(states.map(state => sql`${state}`), sql`, `)}) ORDER BY session_id`)
    return rows.map(row => row.payload)
  }

  async createSession(s: Session): Promise<Session> {
    if (!s.folderId) return this.insertSession(s)
    return this.db.transaction(async tx => {
      // A harness switch can inherit a folder that has just been deleted.
      const folder = await tx.execute(sql`SELECT id FROM session_folders
        WHERE id = ${s.folderId} AND user_id = ${s.userId} FOR KEY SHARE`)
      return new PostgresStore(this.pool, tx).insertSession(folder.rowCount ? s : { ...s, folderId: null })
    })
  }

  private async insertSession(s: Session): Promise<Session> {
    const insert = this.db.insert(sessionsTable).values({
      ...s,
      checkpointStartedAt: s.checkpointStartedAt ? new Date(s.checkpointStartedAt) : null,
      lastActiveAt: new Date(s.lastActiveAt),
      createdAt: new Date(s.createdAt),
      updatedAt: new Date(s.updatedAt),
    })
    if (s.isBotChat && s.botId) {
      const [chat] = await insert.onConflictDoUpdate({
        target: [sessionsTable.userId, sessionsTable.botId],
        targetWhere: sql`is_bot_chat`,
        set: { title: sql`CASE WHEN sessions.title_edited THEN sessions.title ELSE excluded.title END` },
      }).returning()
      await this.notifyUserSessions(this.db, chat.userId)
      return mapSession(chat)
    }
    await insert
    await this.notifyUserSessions(this.db, s.userId)
    return s
  }

  async reuseBotChat(userId: string, botId: string, title: string): Promise<Session | null> {
    const [chat] = await this.db.update(sessionsTable)
      .set({ title: sql`CASE WHEN title_edited THEN title ELSE ${title} END` })
      .where(and(eq(sessionsTable.userId, userId), eq(sessionsTable.botId, botId), sql`is_bot_chat`)).returning()
    if (!chat) return null
    await this.notifyUserSessions(this.db, userId)
    return mapSession(chat)
  }

  async getSession(id: string, lock?: "update"): Promise<Session | null> {
    const query = this.db.select().from(sessionsTable).where(eq(sessionsTable.id, id))
    const [row] = await (lock ? query.for(lock) : query)
    return row ? mapSession(row) : null
  }

  async sessionExists(id: string): Promise<boolean> {
    const [row] = await this.db.select({ id: sessionsTable.id }).from(sessionsTable).where(eq(sessionsTable.id, id))
    return Boolean(row)
  }

  async listFolders(userId: string) {
    return (await this.db.execute<SessionFolder>(sql`SELECT id, name, is_default AS "isDefault"
      FROM session_folders WHERE user_id = ${userId} ORDER BY name`)).rows
  }

  async setDefaultFolder(userId: string, folderId: string | null, scopedId?: string) {
    return this.db.transaction(async tx => {
      const { rows } = await tx.execute<{ id: string; is_default: boolean }>(sql`SELECT id, is_default
        FROM session_folders WHERE user_id = ${userId} ORDER BY id FOR UPDATE`)
      const targetId = folderId ?? scopedId
      const target = rows.find(row => row.id === targetId)
      if (targetId && !target) return false
      if (folderId === null && scopedId && !target?.is_default) return true
      await tx.execute(sql`UPDATE session_folders SET is_default = COALESCE(id = ${folderId}, FALSE)
        WHERE user_id = ${userId}`)
      await this.notifyUserSessions(tx, userId)
      return true
    })
  }

  async saveFolder(userId: string, name: string, id?: string) {
    try {
      const { rows } = await this.db.execute<SessionFolder>(id
        ? sql`UPDATE session_folders SET name = ${name} WHERE id = ${id} AND user_id = ${userId} RETURNING id, name, is_default AS "isDefault"`
        : sql`INSERT INTO session_folders (id, user_id, name) VALUES (${randomUUID()}, ${userId}, ${name}) RETURNING id, name, is_default AS "isDefault"`)
      if (rows.length) await this.notifyUserSessions(this.db, userId)
      return rows[0] ?? null
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return null
      throw error
    }
  }

  async deleteFolder(userId: string, id: string) {
    return this.db.transaction(async tx => {
      const result = await tx.execute(sql`DELETE FROM session_folders WHERE id = ${id} AND user_id = ${userId}`)
      if (!result.rowCount) return false
      await tx.execute(sql`UPDATE sessions SET folder_id = NULL WHERE user_id = ${userId} AND folder_id = ${id}`)
      await this.notifyUserSessions(tx, userId)
      return true
    })
  }

  async moveSession(userId: string, id: string, folderId: string | null) {
    return this.db.transaction(async tx => {
      // Serialize moves with deletion so a concurrent move cannot strand a session.
      if (folderId !== null && !(await tx.execute(sql`SELECT id FROM session_folders
        WHERE id = ${folderId} AND user_id = ${userId} FOR KEY SHARE`)).rowCount) return false
      const result = await tx.execute(sql`UPDATE sessions SET folder_id = ${folderId} WHERE id = ${id} AND user_id = ${userId}`)
      if (result.rowCount) await this.notifyUserSessions(tx, userId)
      return !!result.rowCount
    })
  }

  async participatedSessions(userId: string, limit: number) {
    // A harness switch moves the conversation to a linked session, which keeps its participants.
    const pinned = sql`COALESCE((SELECT member.pinned FROM session_members member
      WHERE member.user_id = ${userId} AND member.session_id = ${sessionsTable.id}), FALSE)`
    const sessions = await this.sidebarSessions(and(ne(sessionsTable.userId, userId), sql`${sessionsTable.id} IN (
      WITH RECURSIVE joined AS (
        SELECT session_id AS id FROM runs WHERE initiator_user_id = ${userId}
        UNION
        SELECT session_id FROM session_members WHERE user_id = ${userId}
        UNION
        SELECT next.id FROM sessions next JOIN joined ON next.linked_from_session_id = joined.id
      ) SELECT id FROM joined)`), limit, pinned)
    const pins = await this.db.execute<{ id: string }>(sql`SELECT session_id AS id FROM session_members WHERE user_id = ${userId} AND pinned`)
    const own = new Set(pins.rows.map(row => row.id))
    return sessions.map(session => ({ ...session, pinned: own.has(session.id) }))
  }

  async pinSession(id: string, userId: string, pinned: boolean) {
    const owned = await this.db.update(sessionsTable).set({ pinned })
      .where(and(eq(sessionsTable.id, id), eq(sessionsTable.userId, userId))).returning({ id: sessionsTable.id })
    if (!owned.length) {
      const joined = await this.db.execute(sql`INSERT INTO session_members (user_id, session_id, pinned)
        SELECT ${userId}, id, ${pinned} FROM sessions WHERE id = ${id}
        ON CONFLICT (user_id, session_id) DO UPDATE SET pinned = EXCLUDED.pinned`)
      if (!joined.rowCount) return false
    }
    await this.notifyUserSessions(this.db, userId)
    return true
  }

  private async sidebarSessions(where: SQL | undefined, limit?: number, first?: SQL): Promise<Session[]> {
    const query = this.db.select({
      ...getTableColumns(sessionsTable),
      lastUserMessage: sql<Session["lastUserMessage"] | null>`last_user_message - 'slackTs'`,
    }).from(sessionsTable).where(where).orderBy(...(first ? [desc(first)] : []), desc(sessionsTable.updatedAt))
    const rows = limit === undefined ? await query : await query.limit(limit)
    const pullRequests = await this.db.execute<SessionPullRequestSummary & { sessionId: string; sessionIds: string[] | null }>(sql`
      SELECT session_id AS "sessionId", session_ids AS "sessionIds", repository, pr_number AS "prNumber", branch, status
      FROM session_pull_requests WHERE ${publishedBy(rows.map(row => row.id))}
      ORDER BY updated_at DESC, repository, pr_number`)
    const bySession = groupPullRequestSummaries(pullRequests.rows)
    return rows.map(({ lastUserMessage, ...row }) => ({
      ...mapSession(row), ...(lastUserMessage && { lastUserMessage }),
      pullRequests: bySession.get(row.id) ?? [],
    }))
  }

  async listSessions(userId?: string, options?: { sidebar: boolean }): Promise<Session[]> {
    if (userId && options?.sidebar) return this.sidebarSessions(eq(sessionsTable.userId, userId))
    const rows = userId
      ? await this.db
          .select()
          .from(sessionsTable)
          .where(eq(sessionsTable.userId, userId))
          .orderBy(desc(sessionsTable.updatedAt))
      : await this.db.select().from(sessionsTable).orderBy(desc(sessionsTable.updatedAt))
    return rows.map(mapSession)
  }

  async conversationPage(sessionId: string, beforeSeq: number | undefined, limit: number, maxChars: number) {
    const result = await this.db.execute(sql`
      SELECT seq, CASE kind WHEN 'user_message' THEN 'user' WHEN 'error' THEN 'error' ELSE 'assistant' END AS role,
             left(CASE WHEN kind = 'error' THEN payload->>'message' ELSE payload->>'text' END, ${maxChars}) AS text, created_at,
             kind = 'user_message' AND payload->'automatic' = 'true'::jsonb AS automatic
      FROM session_events
      WHERE session_id = ${sessionId}
        ${beforeSeq === undefined ? sql`` : sql`AND seq < ${beforeSeq}`}
        AND ((kind IN ('user_message', 'assistant_message') AND jsonb_typeof(payload->'text') = 'string')
          OR (kind = 'error' AND jsonb_typeof(payload->'message') = 'string'))
      ORDER BY seq DESC LIMIT ${limit}`)
    return result.rows.map(row => ({
      seq: Number(row.seq), role: row.role as ConversationMessage["role"], text: String(row.text), at: toIso(row.created_at as Date),
      ...(row.automatic === true && { automatic: true as const }),
    }))
  }

  async runReply(sessionId: string, runId: string, maxChars: number) {
    const result = await this.db.execute(sql`
      SELECT left(payload->>'text', ${maxChars}) AS text FROM session_events
      WHERE session_id = ${sessionId} AND run_id = ${runId}
        AND kind = 'assistant_message' AND jsonb_typeof(payload->'text') = 'string'
      ORDER BY seq DESC LIMIT 1`)
    return result.rows.length ? String(result.rows[0].text) : null
  }

  async searchSessions(userId: string, query: string, limit: number, activeSince?: string): Promise<SessionTextMatch[]> {
    const pattern = likePattern(query)
    // Drizzle drops column qualifiers in single-table projections. Keep the
    // outer sessions.id explicit so it never resolves to session_events.id.
    const match = sql<string | null>`(
      SELECT payload->>'text' FROM session_events
      WHERE session_id = sessions.id
        AND jsonb_typeof(payload->'text') = 'string'
        AND kind IN ('user_message', 'assistant_message')
        AND payload->>'text' ILIKE ${pattern}
      ORDER BY seq DESC LIMIT 1)`
    const rows = await this.db
      .select({ ...getTableColumns(sessionsTable), match })
      .from(sessionsTable)
      .where(and(
        eq(sessionsTable.userId, userId),
        activeSince ? gte(sessionsTable.lastActiveAt, new Date(activeSince)) : undefined,
        sql`(${sessionsTable.title} ILIKE ${pattern} OR ${match} IS NOT NULL)`,
      ))
      // The id breaks ties so a caller paging with a larger limit sees a stable order.
      .orderBy(desc(sessionsTable.lastActiveAt), desc(sessionsTable.id))
      .limit(limit)
    return rows.map(({ match, ...row }) => ({ session: mapSession(row), match }))
  }

  async hideBotSessions(botId: string, userId: string): Promise<void> {
    await this.db.execute(sql`WITH RECURSIVE hidden AS (
        SELECT id FROM sessions WHERE bot_id = ${botId} AND user_id = ${userId}
        UNION SELECT child.id FROM sessions child
          JOIN hidden ON hidden.id IN (child.parent_session_id, child.linked_from_session_id) AND child.user_id = ${userId}
      ) UPDATE sessions SET incognito = TRUE WHERE id IN (SELECT id FROM hidden)`)
    await this.notifyUserSessions(this.db, userId)
  }

  async updateSession(id: string, patch: Partial<Session>, requireCheckpointArchive = false): Promise<Session | null> {
    const values: Record<string, unknown> = { ...patch, updatedAt: new Date() }
    if (patch.lastActiveAt) values.lastActiveAt = new Date(patch.lastActiveAt)
    if (patch.checkpointStartedAt) values.checkpointStartedAt = new Date(patch.checkpointStartedAt)
    if (patch.createdAt) delete values.createdAt
    const update = async (db: typeof this.db) => {
      const [row] = await db.update(sessionsTable).set(values).where(eq(sessionsTable.id, id)).returning()
      if (row) await this.notifyUserSessions(db, row.userId)
      return row ? mapSession(row) : null
    }
    const key = patch.latestCheckpointKey
    if (!requireCheckpointArchive || !key) return update(this.db)
    // The reference and archive lock commit together. Cleanup skips locked rows and a
    // publisher that loses to cleanup cannot point at a missing archive.
    return this.db.transaction(async tx => {
      const archive = await tx.execute(sql`SELECT 1 FROM checkpoint_archives WHERE key = ${key} FOR SHARE`)
      if (!archive.rows.length) throw new CheckpointArchiveGone(key)
      return update(tx)
    })
  }

  async acknowledgeAsk(id: string, ask: string): Promise<void> {
    const [row] = await this.db.update(sessionsTable).set({ needsYou: null, updatedAt: new Date() })
      .where(and(eq(sessionsTable.id, id), eq(sessionsTable.needsYou, ask))).returning({ userId: sessionsTable.userId })
    if (row) await this.notifyUserSessions(this.db, row.userId)
  }

  async deleteSession(id: string): Promise<boolean> {
    const [files, media, res] = await this.db.transaction(async tx => [
      await this.attachments.held(tx, id),
      await this.media.held(tx, id),
      await tx.delete(sessionsTable).where(eq(sessionsTable.id, id)).returning({ userId: sessionsTable.userId }),
    ] as const)
    if (res[0]) await this.notifyUserSessions(this.db, res[0].userId)
    await this.attachments.sweep(files)
    await this.media.sweep(media)
    return res.length > 0
  }

  async saveImage(sessionId: string, name: string, bytes: Buffer) {
    await this.pool.query("INSERT INTO session_images (session_id, name, bytes) VALUES ($1, $2, $3)", [sessionId, name, bytes])
  }

  async getImage(sessionId: string, name: string) {
    const result = await this.pool.query<{ bytes: Buffer }>(
      "SELECT bytes FROM session_images WHERE session_id = $1 AND name = $2", [sessionId, name],
    )
    return result.rows[0]?.bytes
  }

  async saveLocalHandoff(sessionId: string, { runId, repository, branch, base, commit }: LocalHandoff, bytes: Buffer) {
    await this.db.execute(sql`
      INSERT INTO session_local_handoffs (session_id, run_id, repository, branch, base_commit, head_commit, bytes)
      VALUES (${sessionId}, ${runId}, ${repository}, ${branch}, ${base}, ${commit}, ${bytes})
      ON CONFLICT (session_id, run_id) DO NOTHING`)
    const result = await this.db.execute<LocalHandoff>(sql`
      SELECT run_id AS "runId", repository, branch, base_commit AS base, head_commit AS commit
      FROM session_local_handoffs WHERE session_id = ${sessionId} AND run_id = ${runId}`)
    return result.rows[0]!
  }

  async listLocalHandoffs(sessionId: string) {
    const result = await this.db.execute<LocalHandoff>(sql`
      SELECT run_id AS "runId", repository, branch, base_commit AS base, head_commit AS commit
      FROM session_local_handoffs WHERE session_id = ${sessionId} ORDER BY run_id`)
    return result.rows
  }

  async getLocalHandoff(sessionId: string, runId: string) {
    const result = await this.db.execute<{ bytes: Buffer }>(sql`
      SELECT bytes FROM session_local_handoffs WHERE session_id = ${sessionId} AND run_id = ${runId}`)
    return result.rows[0]?.bytes
  }

  async incrementWriterEpoch(id: string): Promise<number> {
    const [row] = await this.db
      .update(sessionsTable)
      .set({
        writerEpoch: sql`${sessionsTable.writerEpoch} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(sessionsTable.id, id))
      .returning({ writerEpoch: sessionsTable.writerEpoch })
    if (!row) throw new Error(`Session ${id} not found`)
    return row.writerEpoch
  }

  async createRun(r: Run): Promise<Run> {
    await this.db.insert(runsTable).values({
      ...r,
      startedAt: new Date(r.startedAt),
      executingAt: r.executingAt ? new Date(r.executingAt) : null,
      finishedAt: r.finishedAt ? new Date(r.finishedAt) : null,
    })
    // A first message adds the session to its sender's sidebar.
    if (r.initiatorUserId) await this.notifyUserSessions(this.db, r.initiatorUserId)
    return r
  }

  async getRun(id: string): Promise<Run | null> {
    const [row] = await this.db.select().from(runsTable).where(eq(runsTable.id, id))
    return row ? mapRun(row) : null
  }

  async githubPermissionDenials(runId: string) {
    const [row] = await this.db.select({ denials: runsTable.githubPermissionDenials }).from(runsTable).where(eq(runsTable.id, runId))
    return row?.denials ?? {}
  }

  async recordGitHubPermissionDenial(runId: string, key: string, permission: string) {
    await this.db.update(runsTable)
      .set({ githubPermissionDenials: sql`${runsTable.githubPermissionDenials} || jsonb_build_object(${key}::text, ${permission}::text)` })
      .where(eq(runsTable.id, runId))
  }

  async slackChannelDenials(runId: string) {
    const [row] = await this.db.select({ denials: runsTable.slackChannelDenials }).from(runsTable).where(eq(runsTable.id, runId))
    return row?.denials ?? {}
  }

  async recordSlackChannelDenial(runId: string, channel: string, denial: string) {
    await this.db.update(runsTable)
      .set({ slackChannelDenials: sql`${runsTable.slackChannelDenials} || jsonb_build_object(${channel}::text, ${denial}::text)` })
      .where(eq(runsTable.id, runId))
  }

  async getMoyaiApiDenial(runId: string, key: string) {
    const [row] = await this.db.select({ denial: sql<MoyaiApiDenial | null>`${runsTable.moyaiApiDenials} -> ${key}::text` })
      .from(runsTable).where(eq(runsTable.id, runId))
    return row?.denial ?? undefined
  }

  async recordMoyaiApiDenial(runId: string, key: string, denial: MoyaiApiDenial) {
    const denials = runsTable.moyaiApiDenials
    await this.db.update(runsTable)
      .set({ moyaiApiDenials: sql`${denials} || jsonb_build_object(${key}::text, ${JSON.stringify(denial)}::jsonb)` })
      .where(and(eq(runsTable.id, runId), isNull(runsTable.finishedAt),
        sql`NOT (${denials} ? ${key}::text) AND (SELECT count(*) FROM jsonb_object_keys(${denials})) < ${MAX_RUN_API_DENIALS}`))
  }

  async clearMoyaiApiDenials(runId: string) {
    await this.db.update(runsTable).set({ moyaiApiDenials: {} }).where(eq(runsTable.id, runId))
  }

  async claimRunTiming(id: string, phase: "model" | "visible"): Promise<boolean> {
    // Rows written before the per-run visible claim hold per-surface "web" /
    // "slack" keys; either one means the run's visible reply was already sampled.
    const alreadyClaimed = phase === "visible"
      ? sql`${runsTable.ttfrObservations} ?| array['visible', 'web', 'slack']`
      : sql`${runsTable.ttfrObservations} ? ${phase}`
    const result = await this.db.update(runsTable)
      .set({ ttfrObservations: sql`${runsTable.ttfrObservations} || jsonb_build_array(${phase}::text)` })
      .where(and(eq(runsTable.id, id), sql`NOT (${alreadyClaimed})`))
    return Boolean(result.rowCount)
  }

  async findRunByOperationKey(sessionId: string, operationKey: string): Promise<Run | null> {
    const [row] = await this.db
      .select()
      .from(runsTable)
      .where(and(eq(runsTable.sessionId, sessionId), eq(runsTable.operationKey, operationKey)))
    return row ? mapRun(row) : null
  }

  // The first authored input fixes the audience of a running turn. Avoid
  // replaying the entire session (including tool output) on each live input.
  async openTurn(sessionId: string) {
    const [row] = await this.db.select({ run: runsTable, source: sql<unknown>`${sessionEventsTable.payload}->'source'` })
      .from(runsTable).innerJoin(sessionEventsTable, and(
        eq(sessionEventsTable.sessionId, runsTable.sessionId), eq(sessionEventsTable.runId, runsTable.id),
        eq(sessionEventsTable.kind, "user_message"),
      ))
      .where(and(eq(runsTable.sessionId, sessionId), isNull(runsTable.finishedAt)))
      .orderBy(asc(sessionEventsTable.seq)).limit(1)
    if (row) return { run: mapRun(row.run), source: row.source }
  }

  async getRunAuthor(sessionId: string, runId: string) {
    const [row] = await this.db.select({ userId: sql<unknown>`${sessionEventsTable.payload}->>'userId'` })
      .from(sessionEventsTable)
      .where(and(eq(sessionEventsTable.sessionId, sessionId), eq(sessionEventsTable.runId, runId),
        eq(sessionEventsTable.kind, "user_message")))
      .orderBy(asc(sessionEventsTable.seq)).limit(1)
    return row?.userId
  }

  async nextQueuedTurn(sessionId: string): Promise<string | undefined> {
    const result = await this.db.execute<{ run_id: string }>(sql`
      SELECT c.run_id FROM session_commands c JOIN runs r ON r.id = c.run_id
      WHERE c.session_id = ${sessionId} AND c.kind = 'turn' AND r.status = 'queued' AND r.finished_at IS NULL
      ORDER BY c.seq LIMIT 1`)
    return result.rows[0]?.run_id
  }

  async listRuns(sessionId: string, { unfinishedOnly = false, authored = false } = {}): Promise<Run[]> {
    const prompt = authored ? sql<string>`COALESCE((
      SELECT payload->>'text' FROM session_events WHERE session_id = runs.session_id
        AND run_id = runs.id AND kind = 'user_message' AND payload ? 'source' AND NOT (payload ? 'steered')
      ORDER BY seq LIMIT 1
    ), runs.prompt)` : runsTable.prompt
    const rows = await this.db
      .select({ ...getTableColumns(runsTable), prompt })
      .from(runsTable)
      .where(and(eq(runsTable.sessionId, sessionId), unfinishedOnly ? isNull(runsTable.finishedAt) : undefined))
      .orderBy(desc(runsTable.startedAt))
    return rows.map(mapRun)
  }

  async countRunsBySession(sessionIds: string[]): Promise<Record<string, number>> {
    if (sessionIds.length === 0) return {}
    const rows = await this.db
      .select({ sessionId: runsTable.sessionId, count: sql<number>`count(*)::int` })
      .from(runsTable)
      .where(inArray(runsTable.sessionId, sessionIds))
      .groupBy(runsTable.sessionId)
    return Object.fromEntries(rows.map(row => [row.sessionId, Number(row.count)]))
  }

  async latestRunStatuses(sessionIds: string[]) {
    if (!sessionIds.length) return new Map<string, Run["status"]>()
    const rows = await this.db.selectDistinctOn([runsTable.sessionId], {
      sessionId: runsTable.sessionId, status: runsTable.status,
    }).from(runsTable).where(sql`${runsTable.sessionId} = ANY(${sql.param(sessionIds)}::text[])`)
      .orderBy(runsTable.sessionId, desc(runsTable.startedAt), desc(runsTable.id))
    return new Map(rows.map(row => [row.sessionId, row.status as Run["status"]]))
  }

  async hasCompletedRun(sessionId: string) {
    const result = await this.db.execute(sql`
      SELECT 1 FROM runs WHERE session_id = ${sessionId} AND status = 'completed' LIMIT 1
    `)
    return result.rows.length > 0
  }

  async pendingBotChatHandoff(sessionId: string, before: number) {
    const result = await this.db.execute<{ source_harness: string | null }>(sql`
      SELECT payload->>'botChatPreviousHarness' AS source_harness FROM session_events
      WHERE session_id = ${sessionId}
        AND (kind = 'assistant_message' OR (seq < ${before} AND kind = 'status' AND payload ? 'botChatPreviousHarness'))
      ORDER BY seq DESC LIMIT 1
    `)
    return result.rows[0]?.source_harness ?? undefined
  }

  async updateRun(id: string, patch: Partial<Run>): Promise<Run | null> {
    const values: Record<string, unknown> = { ...patch }
    delete values.initiatorUserId
    delete values.initiatorSource
    if (patch.finishedAt) {
      values.finishedAt = new Date(patch.finishedAt)
      values.moyaiApiDenials = {}
    }
    // The first attempt to execute wins; requeued attempts keep the original.
    if (patch.executingAt) values.executingAt = sql`COALESCE(${runsTable.executingAt}, ${new Date(patch.executingAt)})`
    if (patch.startedAt) delete values.startedAt
    const [row] = await this.db
      .update(runsTable)
      .set(values)
      .where(eq(runsTable.id, id))
      .returning()
    // The step the sidebar row names belongs to the run that named it, so that run finishing clears it.
    if (row && patch.finishedAt) {
      await this.db.execute(sql`
        UPDATE sessions SET activity = NULL, activity_run_id = NULL WHERE id = ${row.sessionId} AND activity_run_id = ${id}
        RETURNING pg_notify(${USER_SESSIONS_CHANNEL}, user_id)`)
    }
    return row ? mapRun(row) : null
  }

  async clearSlackPreview(sessionId: string, ts: string) {
    await this.db.execute(sql`
      UPDATE sessions SET last_user_message = jsonb_build_object('at', last_user_message->'at', 'text', '')
      WHERE id = ${sessionId} AND last_user_message->>'slackTs' = ${ts}
      RETURNING pg_notify(${USER_SESSIONS_CHANNEL}, user_id)`)
  }

  async appendEvent(
    sessionId: string,
    runId: string | null,
    kind: SessionEventKind,
    payload: Record<string, unknown>,
    options?: PreviewOptions,
  ): Promise<SessionEvent> {
    const id = `evt-${randomUUID()}`
    const message = sidebarMessage(kind, payload, options)
    const preview = message
      ? sql`, last_user_message = ${JSON.stringify(message)}::jsonb || jsonb_build_object('at', now()), needs_you = NULL, next_steps = NULL` : sql``
    const activity = eventUpdatesActivity(kind, payload) ? sql`last_active_at = now(),` : sql``
    // Tool calls come many a second, so the session list hears about one only when it changes what the row says.
    // The row is locked before it is read, so the label this write replaces is the one it is compared with.
    const doing = sidebarActivity(kind, payload)
    const changed = doing === undefined ? sql`` : sql`, activity = ${doing}, activity_run_id = ${doing === null ? null : runId}`
    const proof = sidebarProof(kind, payload)
    const shown = proof ? sql`, proof = ${proof}` : sql``
    const notify = message || proof ? sql`true`
      : doing === undefined ? sql`false` : sql`(SELECT was FROM next) IS DISTINCT FROM ${doing}::text`
    // A replica must never see sequence N+1 before N has committed.
    // pg_notify executes in the same transaction and delivers only after commit.
    const result = await this.db.execute(sql`
      WITH next AS (
        UPDATE sessions s SET latest_event_seq = s.latest_event_seq + 1,
          ${activity} updated_at = now() ${preview} ${changed} ${shown}
        FROM (SELECT id, activity FROM sessions WHERE id = ${sessionId} FOR UPDATE) prior
        WHERE s.id = prior.id
        RETURNING s.latest_event_seq, s.user_id, prior.activity AS was
      ),
      inserted AS (
        INSERT INTO session_events (id, session_id, run_id, seq, kind, payload)
        SELECT ${id}, ${sessionId}, ${runId}, latest_event_seq, ${kind}, ${JSON.stringify(payload)}::jsonb FROM next
        RETURNING seq, created_at
      )
      SELECT seq, created_at, pg_notify(${SESSION_EVENTS_CHANNEL}, ${sessionId}),
        CASE WHEN ${notify} THEN pg_notify(${USER_SESSIONS_CHANNEL}, (SELECT user_id FROM next)) END
      FROM inserted`)
    const row = result.rows[0]
    if (!row) throw new Error(`Session ${sessionId} not found`)
    return { id, sessionId, runId, seq: Number(row.seq), kind, payload, createdAt: toIso(row.created_at as Date) }
  }

  async listEvents(sessionId: string, afterSeq = 0, limit?: number, throughSeq?: number): Promise<SessionEvent[]> {
    const filter = throughSeq === undefined
      ? and(eq(sessionEventsTable.sessionId, sessionId), gt(sessionEventsTable.seq, afterSeq))
      : and(eq(sessionEventsTable.sessionId, sessionId), gt(sessionEventsTable.seq, afterSeq), lte(sessionEventsTable.seq, throughSeq))
    const query = this.db
      .select()
      .from(sessionEventsTable)
      .where(filter)
      .orderBy(asc(sessionEventsTable.seq))
    const rows = limit === undefined ? await query : await query.limit(limit)
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.sessionId,
      runId: r.runId,
      seq: r.seq,
      kind: r.kind as SessionEventKind,
      payload: r.payload,
      createdAt: toIso(r.createdAt),
    }))
  }

  async lastPublication(sessionId: string, kind: "artifact_published" | "preview_published" | "talk_turn", id: string) {
    const { rows: [event] } = await this.db.execute<{ payload: Record<string, unknown> }>(sql`
      SELECT payload FROM session_events WHERE session_id = ${sessionId} AND kind = ${kind}
        AND payload->>'id' = ${id} ORDER BY seq DESC LIMIT 1`)
    return event?.payload
  }

  async listPublications(sessionIds: string[]) {
    if (!sessionIds.length) return []
    const { rows } = await this.db.execute<{ sessionId: string; kind: SessionEventKind; payload: Record<string, unknown> }>(sql`
      SELECT "sessionId", kind, payload FROM (
        SELECT DISTINCT ON (session_id, kind, payload->>'id') session_id AS "sessionId", kind, payload, seq
        FROM session_events WHERE session_id = ANY(${sql.param(sessionIds)}::text[])
          AND kind IN ('artifact_published', 'preview_published')
        ORDER BY session_id, kind, payload->>'id', seq DESC
      ) latest ORDER BY seq DESC`)
    return rows
  }

  async countToolUse(sessionIds: string[], since: Date, timeZone: string) {
    if (!sessionIds.length) return []
    // A tool call is stored again when its details update, possibly on a later day or under a new
    // name. Its first event decides the day and the name, so it counts once.
    const { rows } = await this.db.execute<ToolUseCount>(sql`
      SELECT "sessionId", kind, name, to_char(created_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day, count(*)::int AS count
      FROM (
        SELECT DISTINCT ON (session_id, kind, COALESCE(payload->>'callId', id))
          session_id AS "sessionId", kind, payload->>'name' AS name, created_at
        FROM session_events WHERE session_id = ANY(${sql.param(sessionIds)}::text[])
          AND kind IN ('tool_call', 'skill_loaded') AND payload->>'name' IS NOT NULL
          AND payload->'sourceRunId' IS NULL
        ORDER BY session_id, kind, COALESCE(payload->>'callId', id), seq
      ) first_events
      WHERE created_at >= ${since.toISOString()}::timestamptz
      GROUP BY "sessionId", kind, name, day`)
    return rows.map(row => ({ ...row, count: Number(row.count) }))
  }

  async latestAnswers(sessionIds: string[]) {
    if (!sessionIds.length) return new Map<string, string>()
    const { rows } = await this.db.execute<{ id: string; text: string | null }>(sql`
      SELECT target.id, answer.text FROM unnest(${sql.param(sessionIds)}::text[]) AS target(id)
      CROSS JOIN LATERAL (
        SELECT left(payload->>'text', 4000) AS text FROM session_events
        WHERE session_id = target.id AND kind = 'assistant_message' ORDER BY seq DESC LIMIT 1
      ) answer`)
    return new Map(rows.map(row => [row.id, row.text ?? ""]))
  }

  async previewSessionId(id: string, ownerId: string) {
    const { rows: [event] } = await this.db.execute<{ session_id: string }>(sql`
      SELECT event.session_id FROM session_events event JOIN sessions session ON session.id = event.session_id
      WHERE event.kind = 'preview_published' AND event.payload->>'id' = ${id} AND session.user_id = ${ownerId}
      LIMIT 1`)
    return event?.session_id
  }

  async previewIdByName(sessionId: string, name: string) {
    const { rows: [event] } = await this.db.execute<{ id: string }>(sql`
      SELECT payload->>'id' AS id FROM session_events WHERE session_id = ${sessionId} AND kind = 'preview_published'
        AND lower(payload->>'name') = ${name.toLowerCase()} ORDER BY seq DESC LIMIT 1`)
    return event?.id
  }

  async copyTranscript(source: Session, targetId: string, kinds: readonly SessionEventKind[], harnessName: string) {
    const copied = await this.db.execute(sql`
      INSERT INTO session_events (id, session_id, seq, kind, payload, created_at)
      SELECT ${targetId} || ':' || seq, ${targetId}, row_number() OVER (ORDER BY seq),
        kind, CASE WHEN kind IN ('assistant_message', 'assistant_delta') THEN payload || jsonb_build_object(
          'harnessId', COALESCE(payload->>'harnessId', author.harness_id, ${source.harnessId}::text),
          'harnessName', COALESCE(payload->>'harnessName', CASE
            WHEN COALESCE(payload->>'harnessId', author.harness_id, ${source.harnessId}::text) = ${source.harnessId}
            THEN ${harnessName}::text ELSE COALESCE(payload->>'harnessId', author.harness_id) END)
        ) || CASE WHEN kind = 'assistant_delta' AND run_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM session_events completed
          WHERE completed.session_id = original.session_id AND completed.run_id = original.run_id
            AND completed.kind = 'assistant_message' AND completed.seq <= ${source.latestEventSeq}
        ) THEN '{"handoffCompleted":true}'::jsonb ELSE '{}'::jsonb END ELSE payload END
        || CASE WHEN run_id IS NOT NULL THEN jsonb_build_object('sourceRunId', run_id) ELSE '{}'::jsonb END,
        created_at
      FROM session_events original
      LEFT JOIN (SELECT id AS author_run, harness_id FROM runs WHERE session_id = ${source.id}) author
        ON author.author_run = original.run_id
      WHERE session_id = ${source.id} AND seq <= ${source.latestEventSeq}
        AND kind IN (${sql.join(kinds.map(kind => sql`${kind}`), sql`, `)})
    `)
    if (copied.rowCount && kinds.includes("user_message")) {
      await this.db.execute(sql`WITH copies AS (
        INSERT INTO web_uploads (id, session_id, owner_id, team_id, name, size, chunks)
        SELECT id, ${targetId}, owner_id, team_id, name, size, chunks FROM web_uploads WHERE session_id = ${source.id}
        RETURNING id, storage_id
      ) INSERT INTO web_upload_chunks (storage_id, seq, data)
        SELECT copies.storage_id, c.seq, c.data FROM copies JOIN web_uploads u USING (id)
        JOIN web_upload_chunks c ON c.storage_id = u.storage_id WHERE u.session_id = ${source.id}`)
    }
    // Images are deleted with their session. Keep the new transcript self-contained.
    if (copied.rowCount && kinds.includes("generated_image")) {
      await this.db.execute(sql`
        INSERT INTO session_images (session_id, name, bytes)
        SELECT ${targetId}, name, bytes FROM session_images
        WHERE session_id = ${source.id} AND name IN (
          SELECT payload->>'name' FROM session_events WHERE session_id = ${targetId} AND kind = 'generated_image'
        )
      `)
    }
    if (copied.rowCount && kinds.includes("shared_file")) await this.media.copy(this.db, source.id, targetId)
    // The copy does not go through appendEvent, so the linked session's sidebar row gets its still here.
    if (copied.rowCount && (kinds.includes("generated_image") || kinds.includes("shared_file"))) {
      await this.db.execute(sql`
        UPDATE sessions SET proof = (
          SELECT CASE kind WHEN 'generated_image' THEN 'images/' ELSE 'media/' END || (payload->>'name') FROM session_events
          WHERE session_id = ${targetId} AND kind IN ('generated_image', 'shared_file') AND payload->>'name' IS NOT NULL
          ORDER BY seq DESC LIMIT 1
        ) WHERE id = ${targetId}
      `)
    }
    if (copied.rowCount) await this.updateSession(targetId, { latestEventSeq: copied.rowCount })
  }

  async latestSwitch(sessionId: string) {
    const [event] = await this.db.select({ kind: sessionEventsTable.kind, payload: sessionEventsTable.payload })
      .from(sessionEventsTable)
      .where(sql`session_id = ${sessionId} AND (kind = 'harness_switched' OR
        (kind = 'user_message' AND payload->'automatic' IS DISTINCT FROM 'true'::jsonb))`)
      .orderBy(desc(sessionEventsTable.seq)).limit(1)
    if (event?.kind === "harness_switched") return event.payload
  }

  async turnStart(sessionId: string, runId: string) {
    const result = await this.db.execute<{ seq: number; mentions: unknown; source?: unknown; uploads?: unknown; taskOrigin?: unknown; reportToParent?: unknown; background?: boolean; interactive?: boolean; userAuthored?: boolean; ownerSchedule?: boolean; othersWork?: boolean | null }>(sql`
      SELECT seq, payload->'mentions' AS mentions, payload->'source' AS source,
        payload->'uploads' AS uploads, payload->'taskOrigin' AS "taskOrigin",
        payload->'reportToParent' AS "reportToParent", payload->'background' AS background,
        payload->'interactive' AS interactive, payload->'userAuthored' AS "userAuthored",
        payload->'ownerSchedule' AS "ownerSchedule", payload->'othersWork' AS "othersWork" FROM session_events
      WHERE session_id = ${sessionId} AND run_id = ${runId} AND kind = 'user_message'
      ORDER BY seq ASC LIMIT 1
    `)
    return result.rows[0]
  }

  // One statement for a whole session list. It applies runWakesParent's rule to every unfinished turn.
  async sessionsWakingParent(sessionIds: string[]) {
    if (!sessionIds.length) return []
    // JSON null, false, 0 and "" are what that rule reads as absent.
    const present = (value: SQL) => sql`COALESCE(${value} NOT IN ('null', 'false', '0', '""'), FALSE)`
    const { rows } = await this.db.execute<{ id: string }>(sql`
      SELECT DISTINCT s.id FROM sessions s
      JOIN runs r ON r.session_id = s.id AND r.finished_at IS NULL
      CROSS JOIN LATERAL (
        SELECT payload->'reportToParent' AS report,
          COALESCE(NULLIF(payload->'taskOrigin', 'null'), payload->'reportToParent') AS origin
        FROM session_events WHERE session_id = r.session_id AND run_id = r.id AND kind = 'user_message'
        ORDER BY seq LIMIT 1
      ) start
      LEFT JOIN runs asking ON ${present(sql`start.origin->'parentRunId'`)} AND asking.id = start.origin->>'parentRunId'
      WHERE s.id = ANY(${sql.param(sessionIds)}::text[]) AND s.parent_session_id <> s.id
        AND CASE WHEN s.task_key IS NOT NULL THEN r.operation_key = s.task_key
          ELSE s.bot_id IS NULL AND ${present(sql`start.report`)} END
        AND ${present(sql`start.origin`)}
        AND asking.status IS DISTINCT FROM 'interrupted'`)
    return rows.map(row => row.id)
  }

  async pendingTaskFollowup(sessionId: string) {
    const result = await this.db.execute<{ payload: SessionEvent["payload"] }>(sql`
      SELECT event.payload FROM session_events event
      WHERE event.session_id = ${sessionId} AND event.kind = 'task_result'
        AND event.payload->'followup'->>'sessionId' = ${sessionId}
        AND NOT EXISTS (
          SELECT 1 FROM runs WHERE session_id = event.session_id
            AND operation_key = event.payload->'followup'->>'operationKey'
        )
        AND (event.payload->'followup'->>'parentRunId' IS NULL OR EXISTS (
          SELECT 1 FROM runs WHERE session_id = event.session_id
            AND id = event.payload->'followup'->>'parentRunId'
            AND status IN ('completed', 'failed') AND finished_at IS NOT NULL
        ))
      ORDER BY event.seq ASC LIMIT 1
    `)
    return result.rows[0]?.payload
  }

  async latestUserMessage(sessionId: string, runId: string) {
    const result = await this.db.execute<{ seq: number; text: string; source?: unknown }>(sql`
      SELECT seq, payload->>'text' AS text, payload->'source' AS source FROM session_events
      WHERE session_id = ${sessionId} AND run_id = ${runId} AND kind = 'user_message'
      ORDER BY seq DESC LIMIT 1
    `)
    return result.rows[0]
  }

  async recentTranscript(sessionId: string, before: number, kinds: readonly SessionEventKind[], budget: number, mode: "history" | "handoff" | "in-place-handoff") {
    // Only model history and handoff follow the server-authored context reference.
    // Include the expanded prompt in the budget, without exposing it in copied events.
    const fields = mode === "history" ? ["text"] : transcriptFields
    const result = await this.db.execute<TranscriptEntry & { truncated: boolean }>(sql`
      WITH projected AS (
        SELECT kind, seq, payload->'isError' AS is_error,
          CASE WHEN kind = 'user_message' AND (payload ? 'steered' OR payload->'source' ? 'ownerId')
            THEN payload->'source' END AS speaker,
          CASE WHEN kind = 'user_message' THEN payload->'steered' END AS steered, jsonb_strip_nulls(jsonb_build_object(
          ${sql.join(fields.map(field => field === "text"
            ? sql`'text', coalesce(context.prompt, payload->>'text')`
            : field === "sourceRunId" && mode === "in-place-handoff" ? sql`'sourceRunId', event.run_id`
            : sql`${field}::text, payload->>${field}::text`), sql`, `)}
        )) AS fields
        FROM session_events event
        LEFT JOIN runs context
          ON event.kind = 'user_message' AND context.id = event.payload->>'contextRunId'
        WHERE event.session_id = ${sessionId}
          AND NOT EXISTS (SELECT 1 FROM runs blocked WHERE blocked.id = event.run_id AND blocked.status = 'failed'
            AND starts_with(blocked.error, ${blockedTurnError}))
          AND NOT (kind = 'user_message' AND payload ? 'contextRunId' AND payload ? 'source'
            AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = event.payload->>'contextRunId' AND (
              r.status = 'completed' OR EXISTS (SELECT 1 FROM session_events s WHERE s.run_id = r.id
              AND s.session_id = r.session_id AND (s.kind IN ('tool_call', 'assistant_delta', 'approval_request')
              OR (s.kind IN ('error', 'status') AND s.payload @> '{"submitted":true}'))))))
          AND kind IN (${sql.join(kinds.map(kind => sql`${kind}`), sql`, `)})
          ${mode === "handoff" ? sql`AND seq < ${before} AND run_id IS NULL
            AND NOT (kind = 'assistant_delta' AND payload @> '{"handoffCompleted":true}')`
            : mode === "in-place-handoff" ? sql`AND seq < ${before} AND NOT (kind = 'assistant_delta' AND EXISTS (
              SELECT 1 FROM session_events completed WHERE completed.session_id = event.session_id
                AND completed.run_id = event.run_id AND completed.kind = 'assistant_message' AND completed.seq < ${before}
            ))` : sql`
            AND payload->>'text' <> ''
            AND ((run_id IS NULL AND seq < ${before}) OR EXISTS (
              SELECT 1 FROM session_events prompt
              WHERE prompt.session_id = event.session_id AND prompt.run_id = event.run_id
                AND prompt.kind = 'user_message' AND prompt.seq < ${before}
            ))`}
      ), measured AS (
        SELECT *, greatest(1, (SELECT sum(length(value)) FROM jsonb_each_text(fields))) AS chars
        FROM projected
      ), recent AS (
        SELECT *, sum(chars) OVER (ORDER BY seq DESC) AS used, sum(chars) OVER () AS total
        FROM measured
      )
      SELECT kind, (CASE WHEN used <= ${budget} THEN fields
        WHEN speaker IS NOT NULL THEN '{}'::jsonb ELSE COALESCE((
        SELECT jsonb_object_agg(key, right(value, least(length(value), available)::int))
        FROM (
          SELECT *, ${budget} - (used - chars) - coalesce(sum(length(value)) OVER (
            ORDER BY (key IN ('text', 'message')), key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) AS available
          FROM jsonb_each_text(fields)
        ) boundary WHERE available > 0
      ), '{}'::jsonb) END) || jsonb_strip_nulls(jsonb_build_object('isError', is_error, 'speaker', speaker, 'steered', steered)) AS payload,
      total > ${budget} AS truncated
      FROM recent WHERE used - chars < ${budget}
      ORDER BY seq
    `)
    const events = result.rows.filter(({ payload }) => !payload.speaker || payload.text !== undefined)
    return { events, truncated: result.rows[0]?.truncated ?? false }
  }

  async createApproval(a: Approval): Promise<Approval> {
    await this.db.transaction(async (tx) => {
      const [updatedSession] = await tx.update(sessionsTable)
        .set({ status: "waiting_approval", updatedAt: new Date() })
        .where(eq(sessionsTable.id, a.sessionId))
        .returning({ userId: sessionsTable.userId })
      await tx.update(runsTable).set({ status: "waiting_approval" }).where(eq(runsTable.id, a.runId))
      await tx.insert(approvalsTable).values({
        ...a,
        decidedAt: a.decidedAt ? new Date(a.decidedAt) : null,
        createdAt: new Date(a.createdAt),
      })
      if (updatedSession) await this.notifyUserSessions(tx, updatedSession.userId)
    })
    return a
  }

  async getApproval(id: string): Promise<Approval | null> {
    const [row] = await this.db.select().from(approvalsTable).where(eq(approvalsTable.id, id))
    return row ? mapApproval(row) : null
  }

  async listApprovals(sessionId?: string): Promise<Approval[]> {
    const base = this.db.select().from(approvalsTable)
      .leftJoin(runsTable, eq(approvalsTable.runId, runsTable.id))
      .orderBy(desc(approvalsTable.createdAt))
    const rows = sessionId ? await base.where(eq(approvalsTable.sessionId, sessionId)) : await base
    return rows.map(row => {
      const approval = mapApproval(row.approvals)
      if (approval.status === "pending" && row.runs?.finishedAt != null) {
        return { ...approval, status: "expired" as const }
      }
      return approval
    })
  }

  async listPendingApprovals(sessionIds: string[]) {
    if (!sessionIds.length) return []
    const rows = await this.db.select({ approval: approvalsTable }).from(approvalsTable)
      .innerJoin(runsTable, eq(runsTable.id, approvalsTable.runId))
      .where(and(
        sql`${approvalsTable.sessionId} = ANY(${sql.param(sessionIds)}::text[])`,
        eq(approvalsTable.status, "pending"),
        isNull(runsTable.finishedAt),
      )).orderBy(desc(approvalsTable.createdAt), desc(approvalsTable.id))
    return rows.map(row => mapApproval(row.approval))
  }

  async expirePendingApprovals(runId: string): Promise<void> {
    await this.db.update(approvalsTable)
      .set({ status: "expired" })
      .where(and(eq(approvalsTable.runId, runId), eq(approvalsTable.status, "pending")))
  }

  async changeApproval(expected: Approval, session: Session, decision: ApprovalDecision): Promise<Approval | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(sessionsTable)
        .innerJoin(runsTable, eq(runsTable.sessionId, sessionsTable.id))
        .innerJoin(approvalsTable, eq(approvalsTable.runId, runsTable.id))
        .where(and(eq(sessionsTable.id, session.id), eq(approvalsTable.id, expected.id)))
        .for("update")
      if (!row) return null
      const approval = mapApproval(row.approvals)
      if (!canChangeApproval(expected, session, approval, mapRun(row.runs), mapSession(row.sessions))) return null
      const [updated] = await tx.update(approvalsTable)
        .set({ ...decision, decidedAt: decision.decidedAt ? new Date(decision.decidedAt) : null })
        .where(eq(approvalsTable.id, expected.id))
        .returning()
      const [pending] = await tx.select({ id: approvalsTable.id }).from(approvalsTable)
        .where(and(eq(approvalsTable.runId, expected.runId), eq(approvalsTable.status, "pending")))
        .limit(1)
      const status = pending ? "waiting_approval" : "running"
      await tx.update(sessionsTable).set({ status, updatedAt: new Date() }).where(eq(sessionsTable.id, session.id))
      await tx.update(runsTable).set({ status }).where(eq(runsTable.id, expected.runId))
      await this.notifyUserSessions(tx, row.sessions.userId)
      return mapApproval(updated)
    })
  }

  async upsertBot(b: Bot): Promise<Bot> {
    await this.db
      .insert(botsTable)
      .values({ ...b, createdAt: new Date(b.createdAt), updatedAt: new Date(b.updatedAt) })
      .onConflictDoUpdate({
        target: botsTable.id,
        set: {
          name: b.name,
          description: b.description,
          avatarIcon: b.avatarIcon,
          avatarColor: b.avatarColor,
          visibility: b.visibility ?? "private",
          chatGuests: b.chatGuests ?? [],
          sharedTeamIds: b.sharedTeamIds ?? [],
          sharedOrganizationId: b.sharedOrganizationId ?? null,
          workspaceEdit: b.workspaceEdit ?? null,
          incognito: b.incognito ?? false,
          mcpAccess: b.mcpAccess ?? "all",
          harnessId: b.harnessId,
          blueprintId: b.blueprintId,
          modelId: b.modelId,
          systemPrompt: b.systemPrompt,
          maxChildSessions: b.maxChildSessions,
          githubIdentity: b.githubIdentity ?? "owner",
          schedulePaused: b.schedulePaused ?? false,
          enabled: b.enabled,
          updatedAt: new Date(b.updatedAt),
        },
      })
    return b
  }

  async listBots(): Promise<Bot[]> {
    const rows = await this.db.select().from(botsTable).orderBy(desc(botsTable.updatedAt))
    return rows.map((r) => ({ ...r, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) }))
  }

  async getBot(id: string): Promise<Bot | null> {
    const [r] = await this.db.select().from(botsTable).where(eq(botsTable.id, id))
    return r ? { ...r, createdAt: toIso(r.createdAt), updatedAt: toIso(r.updatedAt) } : null
  }

  async botInUse(id: string): Promise<boolean> {
    const result = await this.db.execute(sql`SELECT
      EXISTS (SELECT 1 FROM sessions WHERE bot_id = ${id} AND (is_bot_chat OR task_key IS NOT NULL))
      OR EXISTS (SELECT 1 FROM automations WHERE bot_id = ${id}) AS used`)
    return result.rows[0].used === true
  }

  async deleteBot(id: string): Promise<boolean> {
    const res = await this.db.delete(botsTable).where(eq(botsTable.id, id)).returning()
    return res.length > 0
  }

  // Outcome storage lives in plugins/outcomes. These stay until every caller asks it directly.
  private get outcomes() { return this.slice(outcomesSlice) }
  listOutcomes(ownerId?: string) { return this.outcomes.listOutcomes(ownerId) }
  getOutcome(id: string) { return this.outcomes.getOutcome(id) }
  upsertOutcome(outcome: Outcome) { return this.outcomes.upsertOutcome(outcome) }
  deleteOutcome(id: string) { return this.outcomes.deleteOutcome(id) }
  getOutcomeData(id: string) { return this.outcomes.getOutcomeData(id) }
  updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string) {
    return this.outcomes.updateOutcomeData(id, update, claim)
  }
  addOutcomePost(post: OutcomePost) { return this.outcomes.addOutcomePost(post) }
  listOutcomePosts(outcomeId: string, limit: number, before?: string) { return this.outcomes.listOutcomePosts(outcomeId, limit, before) }

  async upsertAutomation(a: Automation, expectedRevision?: string): Promise<Automation | null> {
    return this.db.transaction(async tx => {
      const { id, ownerId, createdAt, lastRunAt, lastRunSessionId, lastRunStatus, lastRunError, lastStartError, ...settings } = a
      const values = { ...settings, updatedAt: new Date(a.updatedAt) }
      // A stale edit must not undo a concurrent pause or recreate a deleted schedule.
      const [saved] = expectedRevision
        // Only a checked edit may move whose access runs use.
        ? await tx.update(automationsTable).set({
          ...values, ownerId,
          // The last result belongs to the person it ran as. Without its session link,
          // a run of theirs that is still going cannot report here either.
          lastRunAt: sql`CASE WHEN owner_id = ${ownerId} THEN last_run_at END`,
          lastRunSessionId: sql`CASE WHEN owner_id = ${ownerId} THEN last_run_session_id END`,
          lastRunStatus: sql`CASE WHEN owner_id = ${ownerId} THEN last_run_status END`,
          lastRunError: sql`CASE WHEN owner_id = ${ownerId} THEN last_run_error END`,
          lastStartError: sql`CASE WHEN owner_id = ${ownerId} THEN last_start_error END`,
        }).where(and(
          eq(automationsTable.id, id),
          sql`date_trunc('milliseconds', updated_at) = ${expectedRevision}::timestamptz`,
        )).returning()
        : await tx.insert(automationsTable).values({
          ...values,
          id,
          ownerId,
          createdAt: new Date(createdAt),
          lastRunAt: lastRunAt ? new Date(lastRunAt) : null,
          lastRunSessionId: lastRunSessionId ?? null,
          lastRunStatus: lastRunStatus ?? null,
          lastRunError: lastRunError ?? null,
          lastStartError: lastStartError ?? null,
        }).onConflictDoUpdate({ target: automationsTable.id, set: values }).returning()
      if (!saved) return null
      await tx.execute(sql`INSERT INTO schedule_changes (automation_id) VALUES (${id})
        ON CONFLICT (automation_id) DO UPDATE SET changed_at = now()`)
      return mapAutomation(saved)
    })
  }

  async listAutomations(): Promise<Automation[]> {
    const rows = await this.db.select().from(automationsTable).orderBy(desc(automationsTable.updatedAt))
    return rows.map(mapAutomation)
  }

  async getAutomation(id: string): Promise<Automation | null> {
    const [r] = await this.db.select().from(automationsTable).where(eq(automationsTable.id, id))
    return r ? mapAutomation(r) : null
  }

  async deleteAutomation(id: string): Promise<boolean> {
    return this.db.transaction(async tx => {
      const deleted = await tx.delete(automationsTable).where(eq(automationsTable.id, id)).returning()
      if (!deleted.length) return false
      await tx.execute(sql`INSERT INTO schedule_changes (automation_id) VALUES (${id})
        ON CONFLICT (automation_id) DO UPDATE SET changed_at = now()`)
      return true
    })
  }

  async requestScheduleSync() {
    await this.db.execute(sql`INSERT INTO schedule_changes (automation_id)
      SELECT id FROM automations WHERE trigger_type = 'cron' ON CONFLICT DO NOTHING`)
  }

  async pendingSchedules() {
    const rows = await this.db.execute(sql`SELECT automation_id FROM schedule_changes WHERE changed_at <= now() ORDER BY changed_at LIMIT 25`)
    return rows.rows.map(row => String(row.automation_id))
  }

  async applySchedule(id: string, apply: (auto: Automation | null) => Promise<void>) {
    // Competing workers skip this change. A crash rolls back the acknowledgement,
    // so the next worker retries the same deterministic Temporal schedule ID.
    await this.db.transaction(async tx => {
      const change = await tx.execute(sql`SELECT 1 FROM schedule_changes WHERE automation_id = ${id} FOR UPDATE SKIP LOCKED`)
      if (!change.rows.length) return
      const [row] = await tx.select().from(automationsTable).where(eq(automationsTable.id, id))
      try {
        await apply(row ? mapAutomation(row) : null)
      } catch (error) {
        // Give other schedules a chance to sync even when a batch keeps failing.
        await tx.execute(sql`UPDATE schedule_changes SET changed_at = now() + interval '10 seconds' WHERE automation_id = ${id}`)
        console.warn(`Moyai will retry syncing schedule ${id}: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      await tx.execute(sql`DELETE FROM schedule_changes WHERE automation_id = ${id}`)
    })
  }

  async upsertConnection(c: Connection): Promise<Connection> {
    await this.db
      .insert(connectionsTable)
      .values({ ...c, createdAt: new Date(c.createdAt), updatedAt: new Date(c.updatedAt) })
      .onConflictDoUpdate({
        target: connectionsTable.id,
        set: {
          displayName: c.displayName,
          status: c.status,
          metadata: c.metadata,
          updatedAt: new Date(),
        },
      })
    return c
  }

  async listConnections(ownerId?: string): Promise<Connection[]> {
    const rows = ownerId
      ? await this.db.select().from(connectionsTable).where(eq(connectionsTable.ownerId, ownerId))
      : await this.db.select().from(connectionsTable)
    return rows.map((r) => ({
      ...r,
      provider: r.provider as Connection["provider"],
      scope: r.scope as Connection["scope"],
      status: r.status as Connection["status"],
      createdAt: toIso(r.createdAt),
      updatedAt: toIso(r.updatedAt),
    }))
  }

  async deleteConnection(id: string): Promise<boolean> {
    const res = await this.db.delete(connectionsTable).where(eq(connectionsTable.id, id)).returning()
    return res.length > 0
  }

  // A separate, expiring claim protects pre-admission work across replicas.
  // Never hold a database connection while waiting for gateway sign-in.
  async claimWebhookStart(key: string, owner: string) {
    const result = await this.db.execute(sql`
      INSERT INTO webhook_deliveries (delivery_id, provider) VALUES (${key}, ${owner})
      ON CONFLICT (delivery_id) DO UPDATE SET provider = excluded.provider, received_at = now()
      WHERE webhook_deliveries.received_at < now() - interval '5 minutes'
      RETURNING delivery_id`)
    return result.rows.length > 0
  }

  async releaseWebhookStart(key: string, owner: string) {
    await this.db.execute(sql`DELETE FROM webhook_deliveries WHERE delivery_id = ${key} AND provider = ${owner}`)
  }

  async recordWebhookDelivery(deliveryId: string, provider: string): Promise<boolean> {
    const res = await this.db
      .insert(webhookDeliveriesTable)
      .values({ deliveryId, provider })
      .onConflictDoNothing()
      .returning()
    return res.length > 0
  }

  async hasWebhookDelivery(deliveryId: string) {
    const [row] = await this.db.select().from(webhookDeliveriesTable)
      .where(eq(webhookDeliveriesTable.deliveryId, deliveryId))
    return !!row
  }

  async deleteWebhookDelivery(deliveryId: string): Promise<void> {
    await this.db.delete(webhookDeliveriesTable).where(eq(webhookDeliveriesTable.deliveryId, deliveryId))
  }

  async upsertSessionPullRequest(pr: Omit<SessionPullRequest, "sessionIds" | "updatedAt">): Promise<SessionPullRequest> {
    const sameHead = sql`${sessionPullRequestsTable.headSha} = excluded.head_sha`
    const [row] = await this.db
      .insert(sessionPullRequestsTable)
      .values({ ...pr, repository: pr.repository.toLowerCase(), sessionIds: [pr.sessionId], closeCheckAt: pr.closeCheckAt ? new Date(pr.closeCheckAt) : null })
      .onConflictDoUpdate({
        target: [sessionPullRequestsTable.repository, sessionPullRequestsTable.prNumber],
        // Publishing can finish after a close webhook. Keep its queued check on
        // every head and leave a final merge completely untouched.
        setWhere: ne(sessionPullRequestsTable.status, "merged"),
        set: {
          sessionId: pr.sessionId,
          // Keep every past publisher: rows from before session_ids existed fold their owner in first.
          sessionIds: sql`array_append(array_remove(
            CASE WHEN ${sessionPullRequestsTable.sessionId} = ANY(${sessionPullRequestsTable.sessionIds}) THEN ${sessionPullRequestsTable.sessionIds}
                 ELSE array_append(${sessionPullRequestsTable.sessionIds}, ${sessionPullRequestsTable.sessionId}) END,
            excluded.session_id), excluded.session_id)`,
          branch: pr.branch,
          headSha: pr.headSha,
          status: sql`CASE WHEN ${sameHead} THEN ${sessionPullRequestsTable.status} ELSE excluded.status END`,
          updatedAt: new Date(),
        },
      })
      .returning()
    if (!row) {
      const merged = await this.getSessionPullRequest(pr.repository, pr.prNumber)
      if (!merged) throw new Error("Pull request disappeared after upsert")
      return merged
    }
    const session = await this.getSession(row.sessionId)
    if (session) await this.notifyUserSessions(this.db, session.userId)
    return mapSessionPullRequest(row)
  }

  async getSessionPullRequest(repository: string, prNumber: number): Promise<SessionPullRequest | null> {
    const [row] = await this.db.select().from(sessionPullRequestsTable)
      .where(and(eq(sessionPullRequestsTable.repository, repository.toLowerCase()), eq(sessionPullRequestsTable.prNumber, prNumber)))
    return row ? mapSessionPullRequest(row) : null
  }

  async updateSessionPullRequest(repository: string, prNumber: number, patch: SessionPullRequestPatch, expected?: PullRequestSnapshot): Promise<SessionPullRequest | null> {
    const [row] = await this.db.update(sessionPullRequestsTable)
      .set({ ...patch, closeCheckAt: patch.closeCheckAt == null ? patch.closeCheckAt : new Date(patch.closeCheckAt), updatedAt: new Date() })
      .where(and(eq(sessionPullRequestsTable.repository, repository.toLowerCase()), eq(sessionPullRequestsTable.prNumber, prNumber),
        expected && eq(sessionPullRequestsTable.headSha, expected.headSha),
        expected && (expected.closeCheckAt == null
          ? isNull(sessionPullRequestsTable.closeCheckAt)
          : eq(sessionPullRequestsTable.closeCheckAt, new Date(expected.closeCheckAt))),
        expected && eq(sessionPullRequestsTable.status, expected.status)))
      .returning()
    if (row && patch.status !== undefined) {
      const session = await this.getSession(row.sessionId)
      if (session) await this.notifyUserSessions(this.db, session.userId)
    }
    return row ? mapSessionPullRequest(row) : null
  }

  async duePullRequestCloses(now: string): Promise<SessionPullRequest[]> {
    const pr = sessionPullRequestsTable
    const rows = await this.db.select().from(pr)
      .where(or(and(lte(pr.closeCheckAt, new Date(now)), ne(pr.status, "merged")),
        and(isNull(pr.closeCheckAt), inArray(pr.status, ["open", "clean"]),
          lte(pr.updatedAt, new Date(Date.parse(now) - OPEN_CHECK_INTERVAL_MS)))))
      .orderBy(asc(pr.closeCheckAt), asc(pr.updatedAt), asc(pr.repository), asc(pr.prNumber))
      .limit(CLOSE_CHECK_BATCH_SIZE)
    return rows.map(mapSessionPullRequest)
  }

  async listSessionPullRequests(sessionIds?: string[]): Promise<SessionPullRequest[]> {
    if (sessionIds && sessionIds.length === 0) return []
    const query = this.db.select().from(sessionPullRequestsTable)
    const rows = sessionIds
      ? await query.where(publishedBy(sessionIds)).orderBy(desc(sessionPullRequestsTable.updatedAt))
      : await query.orderBy(desc(sessionPullRequestsTable.updatedAt))
    return rows.map(mapSessionPullRequest)
  }

  async getUser(id: string): Promise<DirectoryUser | null> {
    const [row] = await this.db.select().from(usersTable).where(eq(usersTable.id, id))
    return row ? mapUser(row) : null
  }

  async consumePreviewTicket(nonce: string, expires: number): Promise<boolean> {
    const result = await this.db.execute(sql`
      WITH expired AS (
        DELETE FROM consumed_preview_tickets WHERE nonce IN (
          SELECT nonce FROM consumed_preview_tickets
          WHERE expires_at <= now() ORDER BY expires_at LIMIT 50 FOR UPDATE SKIP LOCKED
        )
      )
      INSERT INTO consumed_preview_tickets (nonce, expires_at)
      SELECT ${nonce}, ${new Date(expires).toISOString()}::timestamptz
      WHERE ${new Date(expires).toISOString()}::timestamptz > now()
      ON CONFLICT DO NOTHING RETURNING nonce
    `)
    return result.rows.length === 1
  }

  async findUserByGrant(grantId: string): Promise<DirectoryUser | null> {
    const [row] = await this.db.select().from(usersTable).where(sql`${grantId} = ANY(${usersTable.grantIds})`).limit(1)
    return row ? mapUser(row) : null
  }

  async findSignInAccount(email: string): Promise<DirectoryUser | null> {
    const [row] = await this.db.select().from(usersTable)
      .where(and(sql`lower(${usersTable.email}) = ${email.toLowerCase()}`, isNotNull(usersTable.passwordHash)))
    return row ? mapUser(row) : null
  }

  async listUsers(): Promise<DirectoryUser[]> {
    const rows = await this.db.select().from(usersTable).orderBy(asc(usersTable.createdAt), asc(usersTable.id))
    return rows.map(mapUser)
  }

  async ensureUser(user: DirectoryUser): Promise<DirectoryUser> {
    await this.db.insert(usersTable).values(userRow(user)).onConflictDoNothing({ target: usersTable.id })
    const stored = await this.getUser(user.id)
    if (!stored) throw new Error("Could not save the user.")
    return stored
  }

  async createUser(user: DirectoryUser): Promise<DirectoryUser> {
    try {
      await this.db.insert(usersTable).values(userRow(user))
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new DirectoryConflict(DUPLICATE_EMAIL)
      throw error
    }
    return user
  }

  // Admin changes serialize on one lock so concurrent edits cannot remove every admin.
  private withAdminLock<T>(fn: (tx: PostgresStore) => Promise<T>): Promise<T> {
    return this.transaction(async (store, tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('moyai-directory-admins', 0))`)
      return fn(store)
    })
  }

  withDirectoryLock<T>(fn: (store: Store) => Promise<T>): Promise<T> {
    return this.withAdminLock(fn)
  }

  async hasActiveAdmin(): Promise<boolean> {
    const result = await this.db.execute(sql`SELECT 1 FROM users WHERE role = 'admin' AND NOT disabled LIMIT 1`)
    return result.rows.length > 0
  }

  async createFirstAdmin(user: DirectoryUser): Promise<DirectoryUser | null> {
    return this.withAdminLock(async tx => {
      if (await tx.hasActiveAdmin()) return null
      const [row] = await tx.db.insert(usersTable).values(userRow(user)).onConflictDoUpdate({
        target: usersTable.id,
        set: { role: "admin", disabled: false },
      }).returning().catch((error: { code?: string }) => {
        if (error.code === "23505") throw new DirectoryConflict(DUPLICATE_EMAIL)
        throw error
      })
      return mapUser(row)
    })
  }

  async updateUser(id: string, patch: UserPatch): Promise<DirectoryUser | null> {
    const { revokeSessions, addGrantId, lastSignInAt, ...fields } = patch
    return this.withAdminLock(async tx => {
      const removesAdmin = (patch.role !== undefined && patch.role !== "admin") || patch.disabled === true
      const wasActiveAdmin = removesAdmin && isActiveAdmin(await tx.getUser(id))
      const [row] = await tx.db.update(usersTable).set({
        ...fields,
        ...(lastSignInAt !== undefined ? { lastSignInAt: lastSignInAt ? new Date(lastSignInAt) : null } : {}),
        ...(revokeSessions ? { sessionEpoch: sql`${usersTable.sessionEpoch} + 1` } : {}),
        ...(addGrantId ? { grantIds: sql`array_append(array_remove(${usersTable.grantIds}, ${addGrantId}), ${addGrantId})` } : {}),
      }).where(eq(usersTable.id, id)).returning().catch((error: { code?: string }) => {
        if (error.code === "23505") throw new DirectoryConflict(DUPLICATE_EMAIL)
        throw error
      })
      if (!row) return null
      if (wasActiveAdmin && !(await tx.hasActiveAdmin())) throw new DirectoryConflict(LAST_ADMIN)
      return mapUser(row)
    })
  }

  async deleteUser(id: string): Promise<boolean> {
    return this.withAdminLock(async tx => {
      const removed = await tx.db.delete(usersTable).where(eq(usersTable.id, id)).returning()
      if (isActiveAdmin(removed[0] ?? null) && !(await tx.hasActiveAdmin())) {
        throw new DirectoryConflict(LAST_ADMIN)
      }
      return removed.length > 0
    })
  }

  async getSetting(key: string): Promise<StoredSetting | null> {
    const [row] = await this.db.select().from(appSettingsTable).where(eq(appSettingsTable.key, key))
    return row ? { value: row.value, updatedAt: toIso(row.updatedAt) } : null
  }

  async putSetting(key: string, value: Record<string, unknown> | null): Promise<void> {
    if (!value) {
      await this.db.delete(appSettingsTable).where(eq(appSettingsTable.key, key))
      return
    }
    await this.db.insert(appSettingsTable).values({ key, value })
      .onConflictDoUpdate({ target: appSettingsTable.key, set: { value, updatedAt: new Date() } })
  }

  async initSetting(key: string, value: Record<string, unknown>): Promise<StoredSetting> {
    await this.db.insert(appSettingsTable).values({ key, value }).onConflictDoNothing()
    const stored = await this.getSetting(key)
    if (!stored) throw new Error(`Setting ${key} could not be initialized.`)
    return stored
  }

  withSettingLock<T>(key: string, fn: (store: Store) => Promise<T>): Promise<T> {
    return this.transaction(async (store, tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`moyai-setting:${key}`}, 0))`)
      return fn(store)
    })
  }

  async listSandboxPlugins(): Promise<SandboxPlugin[]> {
    const rows = await this.db.select().from(sandboxPluginsTable).orderBy(asc(sandboxPluginsTable.id))
    const plugins: SandboxPlugin[] = []
    for (const row of rows) {
      const parsed = SandboxPluginSchema.safeParse(row.plugin)
      if (parsed.success) {
        plugins.push(parsed.data)
      } else {
        console.warn(`Skipping invalid sandbox plugin row '${row.id}': ${parsed.error.issues[0]?.message ?? "invalid schema"}`)
      }
    }
    return plugins
  }

  async getSandboxPlugin(id: string): Promise<SandboxPlugin | null> {
    const [row] = await this.db.select().from(sandboxPluginsTable).where(eq(sandboxPluginsTable.id, id))
    return row ? SandboxPluginSchema.parse(row.plugin) : null
  }

  async upsertSandboxPlugin(plugin: SandboxPlugin): Promise<SandboxPlugin> {
    const parsed = SandboxPluginSchema.parse(plugin)
    const now = new Date()
    await this.db.insert(sandboxPluginsTable).values({
      id: parsed.id,
      plugin: parsed as unknown as Record<string, unknown>,
      createdAt: new Date(parsed.createdAt),
      updatedAt: now,
    }).onConflictDoUpdate({
      target: sandboxPluginsTable.id,
      set: { plugin: parsed as unknown as Record<string, unknown>, updatedAt: now },
    })
    return parsed
  }

  async deleteSandboxPlugin(id: string): Promise<boolean> {
    const removed = await this.db.delete(sandboxPluginsTable).where(eq(sandboxPluginsTable.id, id)).returning({ id: sandboxPluginsTable.id })
    return removed.length > 0
  }
}

/** A slice's saved fields, checked, or undefined when `fields` has none. The caller removes them once the slice holds them. */
function savedSliceFields(slice: MemorySlice, fields: Record<string, unknown>): Record<string, unknown> | undefined {
  const shape = slice.snapshot()
  const names = Object.keys(shape).filter(name => Object.hasOwn(fields, name))
  if (!names.length) return undefined
  const saved = Object.fromEntries(names.map(name => [name, fields[name]]))
  assertSnapshot(shape, saved)
  return saved
}

export class MemoryStore implements Store {
  afterCommit(callback: () => void): void {
    callback()
  }

  private readonly slices = new Map<{ memory(): MemorySlice }, MemorySlice>()
  // Restored fields of slices nothing has asked for yet. They are saved back unchanged.
  private detached: Record<string, unknown> = {}

  slice<T extends SliceMethods<T>>(slice: StoreSlice<T>): T {
    let instance = this.slices.get(slice)
    if (!instance) {
      instance = slice.memory()
      // A slice that reused a field name would replace that data on the next save.
      const taken = new Set([...Object.keys(this.ownSnapshot()), ...[...this.slices.values()].flatMap(other => Object.keys(other.snapshot()))])
      const clash = Object.keys(instance.snapshot()).find(name => taken.has(name))
      if (clash) throw new Error(`Store slice ${slice.id} cannot save a field named ${clash}: it is already in use.`)
      const saved = savedSliceFields(instance, this.detached)
      if (saved) instance.restore(saved)
      this.adoptSlice(instance, slice.operations)
      // Only now does the slice hold its data. A failure above leaves the saved fields where they were.
      this.slices.set(slice, instance)
      for (const name of Object.keys(saved ?? {})) delete this.detached[name]
    }
    return instance as unknown as T
  }

  /** Called once for each new slice, before anything uses it. */
  protected adoptSlice(_instance: object, _operations: Record<string, SliceOperation>): void {}

  /** Data only: local persistence never saves promises, listeners or in-flight ownership claims. */
  snapshot(): Record<string, unknown> {
    const data: Record<string, unknown> = { ...this.ownSnapshot(), ...this.detached }
    for (const slice of this.slices.values()) Object.assign(data, slice.snapshot())
    return data
  }

  private ownSnapshot() {
    return {
      folders: this.folders,
      grants: this.grants,
      attempt: this.attempt,
      lastAttempts: this.lastAttempts,
      sessions: this.sessions,
      runs: this.runs,
      runTimings: this.runTimings,
      runGitHubDenials: this.runGitHubDenials,
      runSlackChannelDenials: this.runSlackChannelDenials,
      runApiDenials: this.runApiDenials,
      sidebarMessages: this.sidebarMessages,
      memberPins: this.memberPins,
      events: this.events,
      images: this.images,
      localHandoffs: this.localHandoffs,
      approvals: this.approvals,
      bots: this.bots,
      automations: this.automations,
      connections: this.connections,
      sandboxPlugins: this.sandboxPlugins,
      webhooks: this.webhooks,
      wakes: this.wakes,
      goals: this.goals,
      pullRequests: this.pullRequests,
      users: this.users,
      settings: this.settings,
      consumedPreviewTickets: this.consumedPreviewTickets,
      attachments: this.attachments.snapshot(), media: this.media.snapshot(),
    }
  }

  restore(snapshot: unknown) {
    if (snapshot && Object.getPrototypeOf(snapshot) === Object.prototype && !Object.hasOwn(snapshot, "runSlackChannelDenials")) {
      snapshot = { ...snapshot, runSlackChannelDenials: new Map() }
    }
    if (!snapshot || Object.getPrototypeOf(snapshot) !== Object.prototype) throw new Error("Invalid local store data")
    const shape = this.ownSnapshot()
    // Fields the store does not own belong to slices.
    const own: Record<string, unknown> = {}
    const detached: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(snapshot)) (Object.hasOwn(shape, key) ? own : detached)[key] = value
    assertSnapshot(shape, own)
    // Check every slice before replacing any live data. A slice the snapshot does not mention starts empty.
    const slices = [...this.slices].map(([slice, instance]) =>
      [instance, savedSliceFields(instance, detached) ?? slice.memory().snapshot()] as const)
    for (const [, fields] of slices) for (const name of Object.keys(fields)) delete detached[name]
    const { attachments, media, ...data } = own
    this.attachments.restore(attachments)
    this.media.restore(media)
    Object.assign(this, data)
    this.detached = detached
    for (const [instance, fields] of slices) instance.restore(fields)
  }


  async lastPublication(sessionId: string, kind: "artifact_published" | "preview_published" | "talk_turn", id: string) {
    return this.events.get(sessionId)?.findLast(event => event.kind === kind && event.payload.id === id)?.payload
  }
  async listPublications(sessionIds: string[]) {
    const latest = new Map<string, SessionEvent>()
    for (const sessionId of new Set(sessionIds)) for (const event of this.events.get(sessionId) ?? []) {
      if (event.kind === "artifact_published" || event.kind === "preview_published") {
        latest.set(`${sessionId}:${event.kind}:${event.payload.id}`, event)
      }
    }
    return [...latest.values()].sort((a, b) => b.seq - a.seq)
      .map(({ sessionId, kind, payload }) => ({ sessionId, kind, payload }))
  }
  async countToolUse(sessionIds: string[], since: Date, timeZone: string) {
    const counts = new Map<string, ToolUseCount>()
    const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    for (const sessionId of new Set(sessionIds)) {
      // A call counts once, on the day and under the name of its first event.
      const seen = new Set<string>()
      for (const event of this.events.get(sessionId) ?? []) {
        const { kind, payload } = event
        if ((kind !== "tool_call" && kind !== "skill_loaded") || typeof payload.name !== "string" || payload.sourceRunId !== undefined) continue
        const call = JSON.stringify([kind, typeof payload.callId === "string" ? payload.callId : event.id])
        if (seen.has(call)) continue
        seen.add(call)
        const at = new Date(event.createdAt)
        if (at < since) continue
        const day = dayOf.format(at)
        const key = JSON.stringify([sessionId, kind, payload.name, day])
        const entry = counts.get(key) ?? { sessionId, kind, name: payload.name, day, count: 0 }
        entry.count += 1
        counts.set(key, entry)
      }
    }
    return [...counts.values()]
  }
  async latestAnswers(sessionIds: string[]) {
    const answers = new Map<string, string>()
    for (const id of sessionIds) {
      const answer = this.events.get(id)?.findLast(event => event.kind === "assistant_message")
      if (answer) answers.set(id, typeof answer.payload.text === "string" ? answer.payload.text : "")
    }
    return answers
  }
  async previewSessionId(id: string, ownerId: string) {
    for (const [sessionId, events] of this.events) {
      if (this.sessions.get(sessionId)?.userId === ownerId && events.some(event => event.kind === "preview_published" && event.payload.id === id)) return sessionId
    }
  }
  async previewIdByName(sessionId: string, name: string) {
    const id = this.events.get(sessionId)?.findLast(event => event.kind === "preview_published" &&
      typeof event.payload.name === "string" && event.payload.name.toLowerCase() === name.toLowerCase())?.payload.id
    return typeof id === "string" ? id : undefined
  }
  private folders = new Map<string, SessionFolder & { userId: string }>()

  async listFolders(userId: string) {
    return [...this.folders.values()].filter(folder => folder.userId === userId)
      .map(({ id, name, isDefault }) => ({ id, name, isDefault: Boolean(isDefault) })).sort((a, b) => a.name.localeCompare(b.name))
  }

  async setDefaultFolder(userId: string, folderId: string | null, scopedId?: string) {
    const targetId = folderId ?? scopedId
    const target = targetId ? this.folders.get(targetId) : undefined
    if (targetId && target?.userId !== userId) return false
    if (folderId === null && scopedId && !target?.isDefault) return true
    for (const folder of this.folders.values()) {
      if (folder.userId === userId) folder.isDefault = folder.id === folderId
    }
    this.notifyUserSessions(userId)
    return true
  }

  async saveFolder(userId: string, name: string, id?: string) {
    if (id && this.folders.get(id)?.userId !== userId) return null
    for (const folder of this.folders.values()) {
      if (folder.userId === userId && folder.name === name && folder.id !== id) return null
    }
    const folder = { id: id ?? randomUUID(), name, isDefault: Boolean(id && this.folders.get(id)?.isDefault) }
    this.folders.set(folder.id, { ...folder, userId })
    this.notifyUserSessions(userId)
    return folder
  }

  async deleteFolder(userId: string, id: string) {
    if (this.folders.get(id)?.userId !== userId) return false
    this.folders.delete(id)
    for (const session of this.sessions.values()) {
      if (session.userId === userId && session.folderId === id) session.folderId = null
    }
    this.notifyUserSessions(userId)
    return true
  }

  async moveSession(userId: string, id: string, folderId: string | null) {
    const session = this.sessions.get(id)
    if (session?.userId !== userId || (folderId !== null && this.folders.get(folderId)?.userId !== userId)) return false
    session.folderId = folderId
    this.notifyUserSessions(userId)
    return true
  }

  readonly attachments = new MemoryAttachments()
  readonly media = new MemoryMedia()
  private grants = new Map<string, string>()
  private grantUpdates = new Map<string, Promise<void>>()

  async getGatewayGrant(userId: string): Promise<string | null> {
    return this.grants.get(userId) ?? null
  }

  async listGatewayGrants(prefix: string, suffix = ""): Promise<{ key: string; encrypted: string }[]> {
    return [...this.grants].filter(([key]) => key.startsWith(prefix) && key.endsWith(suffix))
      .map(([key, encrypted]) => ({ key, encrypted }))
  }

  async updateGatewayGrant(userId: string, update: GrantUpdate): Promise<void> {
    const previous = this.grantUpdates.get(userId) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const next = await update(this.grants.get(userId) ?? null, this)
      if (next === null) this.grants.delete(userId)
      else this.grants.set(userId, next)
    })
    this.grantUpdates.set(userId, pending)
    try {
      await pending
    } finally {
      if (this.grantUpdates.get(userId) === pending) this.grantUpdates.delete(userId)
    }
  }

  private admissions: Promise<void> = Promise.resolve()

  withTaskLock<T>(_botId: string | null, _automationId: string | null, fn: (store: Store) => Promise<T>): Promise<T> {
    const result = this.admissions.then(() => fn(this))
    this.admissions = result.then(() => {}, () => {})
    return result
  }

  async findTask(key: string) {
    return [...this.sessions.values()].find(s => s.taskKey === key) ?? null
  }

  async countTasks(scope: { botId: string } | { automationId: string }) {
    return [...this.runs.values()].filter(run => {
      const session = this.sessions.get(run.sessionId)
      if (!session || run.finishedAt || run.operationKey !== session.taskKey) return false
      return "botId" in scope ? session.botId === scope.botId : session.automationId === scope.automationId
    }).length
  }

  async automationRunStatuses(automationId: string): Promise<Record<string, RunStatus>> {
    return Object.fromEntries([...this.runs.values()].filter(run => {
      const session = this.sessions.get(run.sessionId)
      return session?.automationId === automationId && run.operationKey === session.taskKey
    }).map(run => [run.sessionId, run.status]))
  }

  async noteAutomationRun(id: string) {
    const auto = this.automations.get(id)
    if (auto) auto.lastRunAt = new Date().toISOString()
  }

  private attempt = 0
  private lastAttempts = new Map<string, number>()

  async nextAutomationAttempt() { return ++this.attempt }

  async recordAutomationOutcome(id: string, outcome: AutomationOutcome) {
    const auto = this.automations.get(id)
    if (!auto) return
    if (outcome.expectedSessionId !== undefined && auto.lastRunSessionId !== outcome.expectedSessionId) return
    if (!outcome.expectedSessionId) {
      const attempt = outcome.attempt ?? ++this.attempt
      if (attempt <= (this.lastAttempts.get(id) ?? 0)) {
        if (outcome.lastRunStatus !== "running" || !outcome.lastRunSessionId) return
        if (!auto.lastRunSessionId && (auto.lastRunStatus === "failed" || auto.lastRunStatus === "auth_required")) {
          auto.lastStartError ??= auto.lastRunError
        }
      } else {
        this.lastAttempts.set(id, attempt)
        auto.lastStartError = outcome.lastStartError ?? null
      }
    }
    if (outcome.lastRunAt !== undefined) auto.lastRunAt = outcome.lastRunAt
    if (outcome.lastRunSessionId !== undefined) auto.lastRunSessionId = outcome.lastRunSessionId
    auto.lastRunStatus = outcome.lastRunStatus
    auto.lastRunError = outcome.lastRunError ?? null
  }

  private sessions = new Map<string, Session>()
  private sessionUpdates = new Map<string, Promise<unknown>>()
  private runs = new Map<string, Run>()
  private runTimings = new Map<string, Set<string>>()
  private runGitHubDenials = new Map<string, Record<string, string>>()
  private runSlackChannelDenials = new Map<string, Record<string, string>>()
  private runApiDenials = new Map<string, Map<string, MoyaiApiDenial>>()
  private sidebarMessages = new Map<string, SidebarMessage>()
  /** Pins on other people's sessions, by user and then session. */
  private memberPins = new Map<string, Map<string, boolean>>()
  private events = new Map<string, SessionEvent[]>()
  private images = new Map<string, Map<string, Buffer>>()
  private localHandoffs = new Map<string, Map<string, { handoff: LocalHandoff; bytes: Buffer }>>()
  private approvals = new Map<string, Approval>()
  private bots = new Map<string, Bot>()
  private automations = new Map<string, Automation>()
  private connections = new Map<string, Connection>()
  private sandboxPlugins = new Map<string, SandboxPlugin>()
  private webhooks = new Set<string>()
  private sessionListListeners = new Map<string, Set<() => void>>()

  subscribeSessions(userId: string, onNotify: () => void): () => void {
    let listeners = this.sessionListListeners.get(userId)
    if (!listeners) {
      listeners = new Set()
      this.sessionListListeners.set(userId, listeners)
    }
    listeners.add(onNotify)
    return () => {
      const current = this.sessionListListeners.get(userId)
      if (!current) return
      current.delete(onNotify)
      if (current.size === 0) this.sessionListListeners.delete(userId)
    }
  }

  private notifyUserSessions(userId: string): void {
    const listeners = this.sessionListListeners.get(userId)
    if (!listeners) return
    for (const fn of [...listeners]) fn()
  }

  async init(): Promise<void> {}
  async close(): Promise<void> {
    this.sessionListListeners.clear()
  }

  async withSession<T>(id: string, fn: (store: MemoryStore, session: Session) => Promise<T>): Promise<T> {
    const previous = this.sessionUpdates.get(id) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const session = await this.getSession(id)
      if (!session) throw new SessionNotFound(id)
      return fn(this, session)
    })
    this.sessionUpdates.set(id, pending)
    try {
      return await pending
    } finally {
      if (this.sessionUpdates.get(id) === pending) this.sessionUpdates.delete(id)
    }
  }

  private wakes = new Map<string, SessionWake>()

  async sessionWakes(query: WakeQuery) {
    return [...this.wakes.values()].filter(w => "sessionId" in query ? w.sessionId === query.sessionId
      : "userId" in query ? w.userId === query.userId
      : "ciRepository" in query ? w.watch?.event === "ci_completed" && w.watch.repository === query.ciRepository
      : "pullRequest" in query ? w.watch && `${w.watch.repository}#${w.watch.prNumber}` === query.pullRequest
      : w.dueAt && w.dueAt <= query.due).map(w => structuredClone(w))
  }

  async saveWake(wake: SessionWake) { this.wakes.set(wake.id, structuredClone(wake)) }

  async removeWake(sessionId: string, id: string) {
    if (this.wakes.get(id)?.sessionId === sessionId) this.wakes.delete(id)
  }

  private goals = new Map<string, Goal>()

  async sessionGoal(sessionId: string) {
    const goal = this.goals.get(sessionId)
    return goal ? structuredClone(goal) : null
  }

  async saveGoal(goal: Goal) { this.goals.set(goal.sessionId, structuredClone(goal)) }

  async removeGoal(sessionId: string) { this.goals.delete(sessionId) }

  async listGoals(states: GoalState[]) {
    return [...this.goals.values()].filter(goal => states.includes(goal.state)).map(goal => structuredClone(goal))
  }

  async createSession(s: Session): Promise<Session> {
    if (s.folderId && this.folders.get(s.folderId)?.userId !== s.userId) s = { ...s, folderId: null }
    if (s.isBotChat) {
      const chat = [...this.sessions.values()].find(row => row.isBotChat && row.userId === s.userId && row.botId === s.botId)
      if (chat) {
        if (!chat.titleEdited) chat.title = s.title
        this.notifyUserSessions(chat.userId)
        return { ...chat }
      }
    }
    this.sessions.set(s.id, { ...s })
    this.events.set(s.id, [])
    this.notifyUserSessions(s.userId)
    return { ...s }
  }
  async reuseBotChat(userId: string, botId: string, title: string): Promise<Session | null> {
    const chat = [...this.sessions.values()].find(row => row.isBotChat && row.userId === userId && row.botId === botId)
    if (!chat) return null
    if (!chat.titleEdited) chat.title = title
    this.notifyUserSessions(userId)
    return { ...chat }
  }

  async getSession(id: string): Promise<Session | null> {
    const s = this.sessions.get(id)
    return s ? { ...s } : null
  }
  async sessionExists(id: string): Promise<boolean> {
    return this.sessions.has(id)
  }
  async listSessions(userId?: string, options?: { sidebar: boolean }): Promise<Session[]> {
    const sessions = [...this.sessions.values()]
      .filter((s) => !userId || s.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return userId && options?.sidebar ? this.sidebarSessions(sessions) : sessions
  }
  async participatedSessions(userId: string, limit: number) {
    const pins = this.memberPins.get(userId) ?? new Map<string, boolean>()
    const joined = new Set([...this.runs.values()].filter(run => run.initiatorUserId === userId).map(run => run.sessionId))
    for (const id of pins.keys()) joined.add(id)
    for (const id of joined) {
      for (const session of this.sessions.values()) if (session.linkedFromSessionId === id) joined.add(session.id)
    }
    return this.sidebarSessions((await this.listSessions())
      .filter(session => session.userId !== userId && joined.has(session.id))
      .map(session => ({ ...session, pinned: pins.get(session.id) === true }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned)).slice(0, limit))
  }
  async pinSession(id: string, userId: string, pinned: boolean) {
    const session = this.sessions.get(id)
    if (!session) return false
    if (session.userId === userId) session.pinned = pinned
    else this.memberPins.set(userId, new Map(this.memberPins.get(userId)).set(id, pinned))
    this.notifyUserSessions(userId)
    return true
  }
  private async sidebarSessions(sessions: Session[]): Promise<Session[]> {
    const bySession = groupPullRequestSummaries(await this.listSessionPullRequests(sessions.map(session => session.id)))
    return sessions.map(session => {
      const message = this.sidebarMessages.get(session.id)
      return {
        ...session,
        ...(message && { lastUserMessage: { at: message.at, text: message.text } }),
        pullRequests: bySession.get(session.id) ?? [],
      }
    })
  }
  async conversationPage(sessionId: string, beforeSeq: number | undefined, limit: number, maxChars: number) {
    const events = this.events.get(sessionId) ?? []
    const page: ConversationMessage[] = []
    for (let i = events.length - 1; i >= 0 && page.length < limit; i--) {
      const { seq, kind, payload, createdAt } = events[i]
      if (beforeSeq !== undefined && seq >= beforeSeq) continue
      // A failed turn ends in an error event instead of a reply, so it is part of the conversation.
      const text = kind === "error" ? payload.message : kind === "user_message" || kind === "assistant_message" ? payload.text : undefined
      if (typeof text !== "string") continue
      page.push({
        seq, role: kind === "user_message" ? "user" : kind === "error" ? "error" : "assistant", text: text.slice(0, maxChars), at: createdAt,
        ...(kind === "user_message" && payload.automatic === true && { automatic: true as const }),
      })
    }
    return page
  }

  async runReply(sessionId: string, runId: string, maxChars: number) {
    const text = this.events.get(sessionId)?.findLast(event => event.runId === runId && event.kind === "assistant_message"
      && typeof event.payload.text === "string")?.payload.text
    return typeof text === "string" ? text.slice(0, maxChars) : null
  }

  async searchSessions(userId: string, query: string, limit: number, activeSince?: string): Promise<SessionTextMatch[]> {
    const needle = query.toLowerCase()
    const results: SessionTextMatch[] = []
    const since = activeSince ? Date.parse(activeSince) : undefined
    const sessions = (await this.listSessions(userId))
      .filter(session => since === undefined || Date.parse(session.lastActiveAt) >= since)
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt) || b.id.localeCompare(a.id))
    for (const session of sessions) {
      if (results.length >= limit) break
      const match = (this.events.get(session.id) ?? []).findLast(e =>
        (sessionSearchKinds as readonly string[]).includes(e.kind) &&
        typeof e.payload.text === "string" && e.payload.text.toLowerCase().includes(needle))
      if (match) results.push({ session: { ...session }, match: String(match.payload.text) })
      else if (session.title.toLowerCase().includes(needle)) results.push({ session: { ...session }, match: null })
    }
    return results
  }
  async hideBotSessions(botId: string, userId: string): Promise<void> {
    const owned = [...this.sessions.values()].filter(session => session.userId === userId)
    const pending = owned.filter(session => session.botId === botId)
    for (const session of pending) {
      session.incognito = true
      pending.push(...owned.filter(child => !pending.includes(child)
        && (child.parentSessionId === session.id || child.linkedFromSessionId === session.id)))
    }
    this.notifyUserSessions(userId)
  }
  async updateSession(id: string, patch: Partial<Session>): Promise<Session | null> {
    const existing = this.sessions.get(id)
    if (!existing) return null
    const next: Session = { ...existing, ...patch, updatedAt: new Date().toISOString() }
    this.sessions.set(id, next)
    this.notifyUserSessions(next.userId)
    return { ...next }
  }
  async acknowledgeAsk(id: string, ask: string): Promise<void> {
    if (this.sessions.get(id)?.needsYou === ask) await this.updateSession(id, { needsYou: null })
  }
  async deleteSession(id: string): Promise<boolean> {
    const existing = this.sessions.get(id)
    for (const [key, w] of this.wakes) if (w.sessionId === id) this.wakes.delete(key)
    this.goals.delete(id)
    this.sidebarMessages.delete(id)
    for (const pins of this.memberPins.values()) pins.delete(id)
    this.events.delete(id)
    this.images.delete(id)
    this.localHandoffs.delete(id)
    this.media.delete(id)
    this.attachments.delete(id, !existing?.latestEventSeq)
    const deleted = this.sessions.delete(id)
    if (deleted && existing) this.notifyUserSessions(existing.userId)
    return deleted
  }
  async saveImage(sessionId: string, name: string, bytes: Buffer) {
    if (!this.sessions.has(sessionId)) throw new Error("Session not found")
    const images = this.images.get(sessionId) ?? new Map<string, Buffer>()
    images.set(name, bytes)
    this.images.set(sessionId, images)
  }
  async getImage(sessionId: string, name: string) {
    return this.images.get(sessionId)?.get(name)
  }

  async saveLocalHandoff(sessionId: string, handoff: LocalHandoff, bytes: Buffer) {
    if (!this.sessions.has(sessionId)) throw new Error("Session not found")
    const exports = this.localHandoffs.get(sessionId) ?? new Map()
    const existing = exports.get(handoff.runId)
    if (existing) return existing.handoff
    exports.set(handoff.runId, { handoff, bytes })
    this.localHandoffs.set(sessionId, exports)
    return handoff
  }

  async listLocalHandoffs(sessionId: string) {
    return [...(this.localHandoffs.get(sessionId)?.values() ?? [])].map(({ handoff }) => handoff)
      .sort((a, b) => a.runId.localeCompare(b.runId))
  }

  async getLocalHandoff(sessionId: string, runId: string) {
    return this.localHandoffs.get(sessionId)?.get(runId)?.bytes
  }
  async incrementWriterEpoch(id: string): Promise<number> {
    const existing = this.sessions.get(id)
    if (!existing) throw new Error(`Session ${id} not found`)
    existing.writerEpoch += 1
    existing.updatedAt = new Date().toISOString()
    return existing.writerEpoch
  }

  async createRun(r: Run): Promise<Run> {
    this.runs.set(r.id, { ...r })
    if (r.initiatorUserId) this.notifyUserSessions(r.initiatorUserId)
    return { ...r }
  }
  async getRun(id: string): Promise<Run | null> {
    const r = this.runs.get(id)
    return r ? { ...r } : null
  }
  async githubPermissionDenials(runId: string) {
    return this.runGitHubDenials.get(runId) ?? {}
  }
  async recordGitHubPermissionDenial(runId: string, key: string, permission: string) {
    if (this.runs.has(runId)) this.runGitHubDenials.set(runId, { ...this.runGitHubDenials.get(runId), [key]: permission })
  }
  async slackChannelDenials(runId: string) {
    return this.runSlackChannelDenials.get(runId) ?? {}
  }
  async recordSlackChannelDenial(runId: string, channel: string, denial: string) {
    if (this.runs.has(runId)) this.runSlackChannelDenials.set(runId, { ...this.runSlackChannelDenials.get(runId), [channel]: denial })
  }
  async getMoyaiApiDenial(runId: string, key: string) {
    return this.runApiDenials.get(runId)?.get(key)
  }
  async recordMoyaiApiDenial(runId: string, key: string, denial: MoyaiApiDenial) {
    const run = this.runs.get(runId)
    if (!run || run.finishedAt) return
    let denials = this.runApiDenials.get(runId)
    if (!denials) this.runApiDenials.set(runId, denials = new Map())
    if (denials.size < MAX_RUN_API_DENIALS && !denials.has(key)) denials.set(key, denial)
  }
  async clearMoyaiApiDenials(runId: string) {
    this.runApiDenials.delete(runId)
  }
  async claimRunTiming(id: string, phase: "model" | "visible"): Promise<boolean> {
    if (!this.runs.has(id)) return false
    let timings = this.runTimings.get(id)
    if (!timings) this.runTimings.set(id, timings = new Set())
    // Legacy per-surface "web" / "slack" keys also count as a visible claim.
    const alreadyClaimed = phase === "visible" ? ["visible", "web", "slack"] : [phase]
    if (alreadyClaimed.some(key => timings.has(key))) return false
    timings.add(phase)
    return true
  }
  async findRunByOperationKey(sessionId: string, operationKey: string): Promise<Run | null> {
    for (const r of this.runs.values()) {
      if (r.sessionId === sessionId && r.operationKey === operationKey) return { ...r }
    }
    return null
  }
  async openTurn(sessionId: string) {
    for (const event of await this.listEvents(sessionId)) {
      if (event.kind !== "user_message" || !event.runId) continue
      const run = this.runs.get(event.runId)
      if (run && !run.finishedAt) return { run: { ...run }, source: event.payload.source }
    }
  }
  async getRunAuthor(sessionId: string, runId: string) {
    return this.events.get(sessionId)?.find(event => event.runId === runId && event.kind === "user_message")?.payload.userId
  }
  async listRuns(sessionId: string, { unfinishedOnly = false, authored = false } = {}): Promise<Run[]> {
    const runs = [...this.runs.values()]
      .filter((r) => r.sessionId === sessionId && (!unfinishedOnly || r.finishedAt === null))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    if (!authored || !runs.length) return runs
    const messages = new Map(this.events.get(sessionId)?.filter(e => e.kind === "user_message" && e.payload.source && !e.payload.steered)
      .map(e => [e.runId, String(e.payload.text)]))
    return runs.map(run => ({ ...run, prompt: messages.get(run.id) ?? run.prompt }))
  }
  async countRunsBySession(sessionIds: string[]): Promise<Record<string, number>> {
    if (sessionIds.length === 0) return {}
    const wanted = new Set(sessionIds)
    const counts: Record<string, number> = {}
    for (const run of this.runs.values()) {
      if (wanted.has(run.sessionId)) counts[run.sessionId] = (counts[run.sessionId] ?? 0) + 1
    }
    return counts
  }
  async latestRunStatuses(sessionIds: string[]) {
    const wanted = new Set(sessionIds)
    const latest = new Map<string, Run>()
    for (const run of this.runs.values()) {
      if (!wanted.has(run.sessionId)) continue
      const previous = latest.get(run.sessionId)
      if (!previous || run.startedAt > previous.startedAt || (run.startedAt === previous.startedAt && run.id > previous.id)) {
        latest.set(run.sessionId, run)
      }
    }
    return new Map([...latest].map(([id, run]) => [id, run.status]))
  }
  async hasCompletedRun(sessionId: string) {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && run.status === "completed") return true
    }
    return false
  }
  async pendingBotChatHandoff(sessionId: string, before: number) {
    const marker = this.events.get(sessionId)?.findLast(event => event.kind === "assistant_message" ||
      (event.seq < before && event.kind === "status" && typeof event.payload.botChatPreviousHarness === "string"))
    return typeof marker?.payload.botChatPreviousHarness === "string" ? marker.payload.botChatPreviousHarness : undefined
  }
  async hasUnfinishedRun(sessionId: string) {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && !run.finishedAt) return true
    }
    return false
  }
  async updateRun(id: string, patch: Partial<Run>): Promise<Run | null> {
    const existing = this.runs.get(id)
    if (!existing) return null
    const next: Run = {
      ...existing, ...patch, initiatorUserId: existing.initiatorUserId, initiatorSource: existing.initiatorSource,
      executingAt: existing.executingAt ?? patch.executingAt ?? null,
    }
    this.runs.set(id, next)
    if (patch.finishedAt) {
      this.runApiDenials.delete(id)
      // The step the sidebar row names belongs to the run whose event last set it.
      const session = this.sessions.get(next.sessionId)
      const named = session?.activity && this.events.get(session.id)?.findLast(e => sidebarActivity(e.kind, e.payload) !== undefined)
      if (session && named && named.runId === id) {
        session.activity = null
        this.notifyUserSessions(session.userId)
      }
    }
    return { ...next }
  }

  async clearSlackPreview(sessionId: string, ts: string) {
    const session = this.sessions.get(sessionId)
    const previous = this.sidebarMessages.get(sessionId)
    if (!session || previous?.slackTs !== ts) return
    this.sidebarMessages.set(sessionId, { at: previous.at, text: "" })
    this.notifyUserSessions(session.userId)
  }

  async appendEvent(
    sessionId: string,
    runId: string | null,
    kind: SessionEventKind,
    payload: Record<string, unknown>,
    options?: PreviewOptions,
  ): Promise<SessionEvent> {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Session ${sessionId} not found`)
    session.latestEventSeq += 1
    const now = new Date().toISOString()
    if (eventUpdatesActivity(kind, payload)) session.lastActiveAt = now
    session.updatedAt = now
    const evt: SessionEvent = {
      id: `evt-${randomUUID()}`,
      sessionId,
      runId,
      seq: session.latestEventSeq,
      kind,
      payload,
      createdAt: now,
    }
    const list = this.events.get(sessionId) ?? []
    list.push(evt)
    this.events.set(sessionId, list)
    const message = sidebarMessage(kind, payload, options)
    const doing = sidebarActivity(kind, payload)
    const changed = doing !== undefined && doing !== (session.activity ?? null)
    if (doing !== undefined) session.activity = doing
    const proof = sidebarProof(kind, payload)
    if (proof) session.proof = proof
    if (message) {
      this.sidebarMessages.set(sessionId, { ...message, at: evt.createdAt })
      session.needsYou = null
      session.nextSteps = null
    }
    if (message || changed || proof) this.notifyUserSessions(session.userId)
    return evt
  }
  async listEvents(sessionId: string, afterSeq = 0, limit?: number, throughSeq?: number): Promise<SessionEvent[]> {
    const events = (this.events.get(sessionId) ?? []).filter((e) => e.seq > afterSeq && (throughSeq === undefined || e.seq <= throughSeq))
    return limit === undefined ? events : events.slice(0, limit)
  }

  async copyTranscript(source: Session, targetId: string, kinds: readonly SessionEventKind[], harnessName: string) {
    const target = this.sessions.get(targetId)!
    const transcript = this.events.get(targetId)!
    const visible = new Set(kinds)
    if (visible.has("user_message")) this.attachments.copyUploads(source.id, targetId)
    if (visible.has("shared_file")) this.media.copy(source.id, targetId)
    const events = this.events.get(source.id) ?? []
    const completed = new Set(events.filter(event => event.seq <= source.latestEventSeq && event.kind === "assistant_message").map(event => event.runId))
    for (const event of events) {
      if (event.seq > source.latestEventSeq) break
      if (!visible.has(event.kind)) continue
      const seq = ++target.latestEventSeq
      let payload = event.runId === null ? event.payload : { ...event.payload, sourceRunId: event.runId }
      if (event.kind === "generated_image" && typeof payload.name === "string") {
        const bytes = this.images.get(source.id)?.get(payload.name)
        if (bytes) await this.saveImage(targetId, payload.name, Buffer.from(bytes))
      }
      if (event.kind === "assistant_delta" || event.kind === "assistant_message") {
        const author = event.runId ? this.runs.get(event.runId) : undefined
        const harnessId = String(payload.harnessId ?? (author?.sessionId === source.id ? author.harnessId : source.harnessId))
        payload = { ...payload, harnessId, harnessName: payload.harnessName ?? (harnessId === source.harnessId ? harnessName : harnessId) }
      }
      if (event.kind === "assistant_delta" && event.runId && completed.has(event.runId)) {
        payload = { ...payload, handoffCompleted: true }
      }
      transcript.push({ ...event, id: `${targetId}:${event.seq}`, sessionId: targetId, runId: null, seq, payload })
      target.proof = sidebarProof(event.kind, payload) ?? target.proof
    }
    if (target.proof) this.notifyUserSessions(target.userId)
  }

  async latestSwitch(sessionId: string) {
    const event = this.events.get(sessionId)?.findLast(e => e.kind === "harness_switched" ||
      (e.kind === "user_message" && e.payload.automatic !== true))
    if (event?.kind === "harness_switched") return event.payload
  }

  async turnStart(sessionId: string, runId: string) {
    const event = this.events.get(sessionId)?.find(e => e.runId === runId && e.kind === "user_message")
    if (event) return { seq: event.seq, mentions: event.payload.mentions, source: event.payload.source, uploads: event.payload.uploads, taskOrigin: event.payload.taskOrigin, reportToParent: event.payload.reportToParent, background: event.payload.background === true, interactive: event.payload.interactive === true, userAuthored: event.payload.userAuthored === true, ownerSchedule: event.payload.ownerSchedule === true, othersWork: event.payload.othersWork as boolean | undefined }
  }

  async sessionsWakingParent(sessionIds: string[]) {
    const waking: string[] = []
    for (const id of sessionIds) {
      const session = this.sessions.get(id)
      if (!session) continue
      for (const run of await this.listRuns(id, { unfinishedOnly: true })) {
        if (session.taskKey && run.operationKey !== session.taskKey) continue
        if (await runWakesParent(this, session, run)) {
          waking.push(id)
          break
        }
      }
    }
    return waking
  }

  async pendingTaskFollowup(sessionId: string) {
    const runs = await this.listRuns(sessionId)
    for (const event of this.events.get(sessionId) ?? []) {
      const followup = event.payload.followup as { sessionId: string; operationKey: string; parentRunId: string | null } | undefined
      if (event.kind !== "task_result" || followup?.sessionId !== sessionId ||
          runs.some(run => run.operationKey === followup.operationKey)) continue
      if (followup.parentRunId && !runs.some(run => run.id === followup.parentRunId && run.finishedAt &&
          (run.status === "completed" || run.status === "failed"))) continue
      return event.payload
    }
  }

  async latestUserMessage(sessionId: string, runId: string) {
    const event = this.events.get(sessionId)?.findLast(e => e.runId === runId && e.kind === "user_message")
    if (typeof event?.payload.text === "string") return { seq: event.seq, text: event.payload.text, source: event.payload.source }
  }

  async recentTranscript(sessionId: string, before: number, kinds: readonly SessionEventKind[], budget: number, mode: "history" | "handoff" | "in-place-handoff") {
    const events = this.events.get(sessionId) ?? []
    const visible = new Set(kinds)
    const priorRuns = new Set<string>()
    if (mode === "history") {
      for (const event of events) {
        if (event.seq >= before) break
        if (event.kind === "user_message" && event.runId) priorRuns.add(event.runId)
      }
    }
    // Only model history and handoff follow the server-authored context reference.
    // Include the expanded prompt in the budget, without exposing it in copied events.
    const fields = mode === "history" ? ["text"] : transcriptFields
    const result: TranscriptEntry[] = []
    let truncated = false
    const completed = mode === "in-place-handoff" ? new Set(events.filter(event =>
      event.seq < before && event.kind === "assistant_message" && event.runId).map(event => event.runId)) : undefined
    for (let i = (mode === "history" ? events.length : Math.min(before - 1, events.length)) - 1; i >= 0; i--) {
      const { kind, payload, runId, seq } = events[i]
      if (!visible.has(kind)) continue
      const of = runId ? this.runs.get(runId) : undefined
      if (of?.status === "failed" && of.error?.startsWith(blockedTurnError)) continue
      if (mode === "history" ? (runId ? !priorRuns.has(runId) : seq >= before) || !payload.text
        : mode === "handoff" ? runId !== null || (kind === "assistant_delta" && payload.handoffCompleted === true)
        : kind === "assistant_delta" && completed?.has(runId)) continue
      if (budget <= 0) { truncated = true; break }
      if (kind === "user_message" && payload.source && typeof payload.contextRunId === "string") {
        const run = this.runs.get(payload.contextRunId)
        if (!run || (run.status !== "completed" && !this.events.get(run.sessionId)?.some(e => e.runId === run.id && (
          ((e.kind === "error" || e.kind === "status") && e.payload.submitted === true)
          || e.kind === "tool_call" || e.kind === "assistant_delta" || e.kind === "approval_request")))) continue
      }
      const projected: SessionEvent["payload"] = { isError: payload.isError }
      if (kind === "user_message" && (payload.steered || (payload.source as { ownerId?: string } | undefined)?.ownerId)) {
        projected.steered = payload.steered
        projected.speaker = payload.source
      }
      let chars = 0
      for (const field of fields) {
        const raw = field === "text" && kind === "user_message" && typeof payload.contextRunId === "string"
          ? this.runs.get(payload.contextRunId)?.prompt ?? payload.text
          : field === "sourceRunId" && mode === "in-place-handoff" ? runId
          : payload[field]
        if (raw == null) continue
        const value = String(raw)
        const remaining = budget - chars
        if (remaining > 0) projected[field] = value.length > remaining ? value.slice(-remaining) : value
        chars += value.length
      }
      truncated ||= chars > budget
      if (projected.speaker && chars > budget) break
      budget -= Math.max(1, chars)
      result.push({ kind, payload: projected })
    }
    return { events: result.reverse(), truncated }
  }

  async createApproval(a: Approval): Promise<Approval> {
    const session = this.sessions.get(a.sessionId)
    const run = this.runs.get(a.runId)
    if (session) {
      session.status = "waiting_approval"
      session.updatedAt = new Date().toISOString()
    }
    if (run) run.status = "waiting_approval"
    this.approvals.set(a.id, { ...a })
    if (session) this.notifyUserSessions(session.userId)
    return { ...a }
  }
  async getApproval(id: string): Promise<Approval | null> {
    return this.approvals.get(id) ?? null
  }
  async listApprovals(sessionId?: string): Promise<Approval[]> {
    return [...this.approvals.values()]
      .filter(a => !sessionId || a.sessionId === sessionId)
      .map(a => {
        if (a.status === "pending") {
          const run = this.runs.get(a.runId)
          if (run?.finishedAt) return { ...a, status: "expired" as const }
        }
        return a
      })
  }
  async listPendingApprovals(sessionIds: string[]) {
    const wanted = new Set(sessionIds)
    return [...this.approvals.values()].filter(approval => {
      const run = this.runs.get(approval.runId)
      return wanted.has(approval.sessionId) && approval.status === "pending" && run?.finishedAt === null
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  }
  async expirePendingApprovals(runId: string): Promise<void> {
    for (const a of this.approvals.values()) {
      if (a.runId === runId && a.status === "pending") {
        this.approvals.set(a.id, { ...a, status: "expired" })
      }
    }
  }
  async changeApproval(expected: Approval, target: Session, decision: ApprovalDecision): Promise<Approval | null> {
    const approval = this.approvals.get(expected.id)
    const run = this.runs.get(expected.runId)
    const session = this.sessions.get(target.id)
    if (!approval || !run || !session || !canChangeApproval(expected, target, approval, run, session)) return null
    const next = { ...approval, ...decision }
    this.approvals.set(expected.id, next)
    const pending = [...this.approvals.values()].some((a) => a.runId === run.id && a.status === "pending")
    run.status = pending ? "waiting_approval" : "running"
    session.status = run.status
    session.updatedAt = new Date().toISOString()
    this.notifyUserSessions(session.userId)
    return next
  }

  async upsertBot(b: Bot): Promise<Bot> {
    const saved: Bot = { ...b, visibility: b.visibility ?? "private", mcpAccess: b.mcpAccess ?? "all" }
    this.bots.set(b.id, saved)
    return { ...saved }
  }
  async listBots(): Promise<Bot[]> {
    return [...this.bots.values()]
  }
  async getBot(id: string): Promise<Bot | null> {
    return this.bots.get(id) ?? null
  }
  async botInUse(id: string): Promise<boolean> {
    for (const s of this.sessions.values()) if (s.botId === id && (s.isBotChat || s.taskKey != null)) return true
    for (const a of this.automations.values()) if (a.botId === id) return true
    return false
  }
  async deleteBot(id: string): Promise<boolean> {
    return this.bots.delete(id)
  }

  // Outcome storage lives in plugins/outcomes. These stay until every caller asks it directly.
  listOutcomes(ownerId?: string) { return this.slice(outcomesSlice).listOutcomes(ownerId) }
  getOutcome(id: string) { return this.slice(outcomesSlice).getOutcome(id) }
  upsertOutcome(outcome: Outcome) { return this.slice(outcomesSlice).upsertOutcome(outcome) }
  deleteOutcome(id: string) { return this.slice(outcomesSlice).deleteOutcome(id) }
  getOutcomeData(id: string) { return this.slice(outcomesSlice).getOutcomeData(id) }
  updateOutcomeData(id: string, update: (data: OutcomeData, fresh: boolean) => OutcomeData, claim?: (data: OutcomeData) => string) {
    return this.slice(outcomesSlice).updateOutcomeData(id, update, claim)
  }
  addOutcomePost(post: OutcomePost) { return this.slice(outcomesSlice).addOutcomePost(post) }
  listOutcomePosts(outcomeId: string, limit: number, before?: string) { return this.slice(outcomesSlice).listOutcomePosts(outcomeId, limit, before) }

  async upsertAutomation(a: Automation, expectedRevision?: string): Promise<Automation | null> {
    const current = this.automations.get(a.id)
    if (expectedRevision && current?.updatedAt !== expectedRevision) return null
    const last = current?.ownerId === a.ownerId ? current : undefined
    const saved = current ? {
      ...a,
      lastRunAt: last?.lastRunAt ?? null,
      lastRunSessionId: last?.lastRunSessionId ?? null,
      lastRunStatus: last?.lastRunStatus ?? null,
      lastRunError: last?.lastRunError ?? null,
      lastStartError: last?.lastStartError ?? null,
    } : { ...a }
    this.automations.set(a.id, saved)
    return { ...saved }
  }
  async listAutomations(): Promise<Automation[]> {
    return [...this.automations.values()]
  }
  async getAutomation(id: string): Promise<Automation | null> {
    return this.automations.get(id) ?? null
  }
  async deleteAutomation(id: string): Promise<boolean> {
    return this.automations.delete(id)
  }

  async upsertConnection(c: Connection): Promise<Connection> {
    this.connections.set(c.id, { ...c })
    return { ...c }
  }
  async listConnections(ownerId?: string): Promise<Connection[]> {
    return [...this.connections.values()].filter((c) => !ownerId || c.ownerId === ownerId)
  }
  async deleteConnection(id: string): Promise<boolean> {
    return this.connections.delete(id)
  }
  private webhookStarts = new Map<string, string>()
  async claimWebhookStart(key: string, owner: string) {
    if (this.webhookStarts.has(key)) return false
    this.webhookStarts.set(key, owner)
    return true
  }
  async releaseWebhookStart(key: string, owner: string) {
    if (this.webhookStarts.get(key) === owner) this.webhookStarts.delete(key)
  }
  async recordWebhookDelivery(deliveryId: string): Promise<boolean> {
    if (this.webhooks.has(deliveryId)) return false
    this.webhooks.add(deliveryId)
    return true
  }
  async hasWebhookDelivery(deliveryId: string) {
    return this.webhooks.has(deliveryId)
  }
  async deleteWebhookDelivery(deliveryId: string): Promise<void> {
    this.webhooks.delete(deliveryId)
  }

  private pullRequests = new Map<string, SessionPullRequest>()

  async upsertSessionPullRequest(pr: Omit<SessionPullRequest, "sessionIds" | "updatedAt">): Promise<SessionPullRequest> {
    const repository = pr.repository.toLowerCase()
    const existing = this.pullRequests.get(`${repository}#${pr.prNumber}`)
    if (existing?.status === "merged") return { ...existing }
    const current = existing?.headSha === pr.headSha ? existing : undefined
    const saved: SessionPullRequest = {
      ...pr,
      repository,
      // Every past publisher keeps its link when a newer session takes over.
      sessionIds: [...(existing?.sessionIds ?? []).filter(id => id !== pr.sessionId), pr.sessionId],
      status: current?.status ?? pr.status,
      closeCheckAt: existing ? existing.closeCheckAt : isoCloseCheck(pr.closeCheckAt),
      updatedAt: new Date().toISOString(),
    }
    this.pullRequests.set(`${repository}#${pr.prNumber}`, saved)
    const owner = this.sessions.get(saved.sessionId)?.userId
    if (owner) this.notifyUserSessions(owner)
    return { ...saved }
  }
  async getSessionPullRequest(repository: string, prNumber: number): Promise<SessionPullRequest | null> {
    const pr = this.pullRequests.get(`${repository.toLowerCase()}#${prNumber}`)
    return pr ? { ...pr } : null
  }
  async updateSessionPullRequest(repository: string, prNumber: number, patch: SessionPullRequestPatch, expected?: PullRequestSnapshot): Promise<SessionPullRequest | null> {
    const key = `${repository.toLowerCase()}#${prNumber}`
    const existing = this.pullRequests.get(key)
    if (!existing || (expected && (existing.headSha !== expected.headSha || existing.status !== expected.status ||
      (existing.closeCheckAt ?? null) !== isoCloseCheck(expected.closeCheckAt)))) return null
    const next: SessionPullRequest = {
      ...existing, ...patch, updatedAt: new Date().toISOString(),
      closeCheckAt: patch.closeCheckAt === undefined ? existing.closeCheckAt : isoCloseCheck(patch.closeCheckAt),
    }
    this.pullRequests.set(key, next)
    const owner = this.sessions.get(next.sessionId)?.userId
    if (owner && patch.status !== undefined) this.notifyUserSessions(owner)
    return { ...next }
  }
  async duePullRequestCloses(now: string): Promise<SessionPullRequest[]> {
    const cutoff = new Date(now).toISOString()
    const stale = new Date(Date.parse(now) - OPEN_CHECK_INTERVAL_MS).toISOString()
    return [...this.pullRequests.values()]
      .filter(pr => pr.closeCheckAt ? pr.status !== "merged" && pr.closeCheckAt <= cutoff
        : (pr.status === "open" || pr.status === "clean") && pr.updatedAt <= stale)
      // Postgres sorts missing times last, so pending closes go first here too.
      .sort((a, b) => (a.closeCheckAt ?? "9999").localeCompare(b.closeCheckAt ?? "9999") || a.updatedAt.localeCompare(b.updatedAt) || a.repository.localeCompare(b.repository) || a.prNumber - b.prNumber)
      .slice(0, CLOSE_CHECK_BATCH_SIZE)
      .map(pr => ({ ...pr }))
  }
  async listSessionPullRequests(sessionIds?: string[]): Promise<SessionPullRequest[]> {
    if (sessionIds && sessionIds.length === 0) return []
    const wanted = sessionIds ? new Set(sessionIds) : null
    return [...this.pullRequests.values()]
      .filter(pr => !wanted || wanted.has(pr.sessionId) || pr.sessionIds.some(id => wanted.has(id)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(pr => ({ ...pr }))
  }

  private users = new Map<string, DirectoryUser>()
  private settings = new Map<string, StoredSetting>()
  private consumedPreviewTickets = new Map<string, number>()

  async consumePreviewTicket(nonce: string, expires: number): Promise<boolean> {
    const now = Date.now()
    if (expires <= now) return false
    for (const [key, deadline] of this.consumedPreviewTickets) {
      if (deadline <= now) this.consumedPreviewTickets.delete(key)
    }
    if (this.consumedPreviewTickets.has(nonce)) return false
    this.consumedPreviewTickets.set(nonce, expires)
    return true
  }

  async getUser(id: string): Promise<DirectoryUser | null> {
    const user = this.users.get(id)
    return user ? { ...user } : null
  }

  async findUserByGrant(grantId: string): Promise<DirectoryUser | null> {
    const user = [...this.users.values()].find(u => u.grantIds.includes(grantId))
    return user ? { ...user } : null
  }

  async findSignInAccount(email: string): Promise<DirectoryUser | null> {
    const user = [...this.users.values()].find(u => u.passwordHash && u.email.toLowerCase() === email.toLowerCase())
    return user ? { ...user } : null
  }

  async listUsers(): Promise<DirectoryUser[]> {
    return [...this.users.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(user => ({ ...user }))
  }

  async ensureUser(user: DirectoryUser): Promise<DirectoryUser> {
    if (!this.users.has(user.id)) this.users.set(user.id, { ...user })
    return { ...this.users.get(user.id)! }
  }

  private assertUniqueEmail(user: DirectoryUser) {
    if (user.passwordHash && [...this.users.values()].some(u =>
      u.id !== user.id && u.passwordHash && u.email.toLowerCase() === user.email.toLowerCase())) {
      throw new DirectoryConflict(DUPLICATE_EMAIL)
    }
  }

  async createUser(user: DirectoryUser): Promise<DirectoryUser> {
    this.assertUniqueEmail(user)
    this.users.set(user.id, { ...user })
    return { ...user }
  }

  async hasActiveAdmin(): Promise<boolean> {
    return [...this.users.values()].some(u => u.role === "admin" && !u.disabled)
  }

  async createFirstAdmin(user: DirectoryUser): Promise<DirectoryUser | null> {
    if (await this.hasActiveAdmin()) return null
    const existing = this.users.get(user.id)
    if (existing) return this.updateUser(user.id, { role: "admin", disabled: false })
    return this.createUser(user)
  }

  async updateUser(id: string, patch: UserPatch): Promise<DirectoryUser | null> {
    const current = this.users.get(id)
    if (!current) return null
    const { revokeSessions, addGrantId, ...fields } = patch
    const next = {
      ...current,
      ...fields,
      sessionEpoch: current.sessionEpoch + (revokeSessions ? 1 : 0),
      grantIds: addGrantId ? [...current.grantIds.filter(id => id !== addGrantId), addGrantId] : current.grantIds,
    }
    this.assertUniqueEmail(next)
    this.users.set(id, next)
    if (isActiveAdmin(current) && !(await this.hasActiveAdmin())) {
      this.users.set(id, current)
      throw new DirectoryConflict(LAST_ADMIN)
    }
    return { ...next }
  }

  async deleteUser(id: string): Promise<boolean> {
    const current = this.users.get(id)
    if (!current) return false
    const othersActive = [...this.users.values()].some(u => u.id !== id && isActiveAdmin(u))
    if (isActiveAdmin(current) && !othersActive) throw new DirectoryConflict(LAST_ADMIN)
    return this.users.delete(id)
  }

  async getSetting(key: string): Promise<StoredSetting | null> {
    const setting = this.settings.get(key)
    return setting ? { value: structuredClone(setting.value), updatedAt: setting.updatedAt } : null
  }

  private directoryUpdates: Promise<void> = Promise.resolve()

  withDirectoryLock<T>(fn: (store: Store) => Promise<T>): Promise<T> {
    const result = this.directoryUpdates.then(() => fn(this))
    this.directoryUpdates = result.then(() => {}, () => {})
    return result
  }

  async putSetting(key: string, value: Record<string, unknown> | null): Promise<void> {
    if (value) this.settings.set(key, { value: structuredClone(value), updatedAt: new Date().toISOString() })
    else this.settings.delete(key)
  }

  async initSetting(key: string, value: Record<string, unknown>): Promise<StoredSetting> {
    if (!this.settings.has(key)) {
      this.settings.set(key, { value: structuredClone(value), updatedAt: new Date().toISOString() })
    }
    return (await this.getSetting(key))!
  }

  private settingUpdates = new Map<string, Promise<void>>()

  withSettingLock<T>(key: string, fn: (store: Store) => Promise<T>): Promise<T> {
    const result = (this.settingUpdates.get(key) ?? Promise.resolve()).then(() => fn(this))
    const tail = result.then(() => {}, () => {})
    this.settingUpdates.set(key, tail)
    void tail.then(() => {
      if (this.settingUpdates.get(key) === tail) this.settingUpdates.delete(key)
    })
    return result
  }

  async listSandboxPlugins(): Promise<SandboxPlugin[]> {
    return [...this.sandboxPlugins.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(plugin => structuredClone(plugin))
  }

  async getSandboxPlugin(id: string): Promise<SandboxPlugin | null> {
    const plugin = this.sandboxPlugins.get(id)
    return plugin ? structuredClone(plugin) : null
  }

  async upsertSandboxPlugin(plugin: SandboxPlugin): Promise<SandboxPlugin> {
    const parsed = SandboxPluginSchema.parse(plugin)
    this.sandboxPlugins.set(parsed.id, structuredClone(parsed))
    return parsed
  }

  async deleteSandboxPlugin(id: string): Promise<boolean> {
    return this.sandboxPlugins.delete(id)
  }
}

export function groupPullRequestSummaries(rows: (SessionPullRequestSummary & { sessionId: string; sessionIds?: string[] | null })[]) {
  const bySession = new Map<string, SessionPullRequestSummary[]>()
  for (const { sessionId, sessionIds, repository, prNumber, branch, status } of rows) {
    // Every session that ever published the pull request keeps its link, not just the current owner.
    for (const id of new Set([...(sessionIds ?? []), sessionId])) {
      const summaries = bySession.get(id) ?? []
      summaries.push({ repository, prNumber, branch, status: status === "clean" ? "open" : status })
      bySession.set(id, summaries)
    }
  }
  return bySession
}

function mapSession({ activityRunId: _activityRunId, ...r }: typeof sessionsTable.$inferSelect): Session {
  return {
    ...r,
    runtimeProfile: r.runtimeProfile as Session["runtimeProfile"],
    status: r.status as Session["status"],
    checkpointStartedAt: r.checkpointStartedAt ? toIso(r.checkpointStartedAt) : null,
    lastActiveAt: toIso(r.lastActiveAt),
    createdAt: toIso(r.createdAt),
    updatedAt: toIso(r.updatedAt),
  }
}

function mapRun(r: typeof runsTable.$inferSelect): Run {
  const { ttfrObservations: _ttfrObservations, githubPermissionDenials: _githubPermissionDenials,
    slackChannelDenials: _slackChannelDenials, moyaiApiDenials: _moyaiApiDenials, ...run } = r
  return {
    ...run,
    status: r.status as Run["status"],
    startedAt: toIso(r.startedAt),
    executingAt: r.executingAt ? toIso(r.executingAt) : null,
    finishedAt: r.finishedAt ? toIso(r.finishedAt) : null,
  }
}

function mapApproval(r: typeof approvalsTable.$inferSelect): Approval {
  return {
    ...r,
    status: r.status as Approval["status"],
    decidedAt: r.decidedAt ? toIso(r.decidedAt) : null,
    createdAt: toIso(r.createdAt),
  }
}

function mapAutomation({ lastAttempt: _, ...r }: typeof automationsTable.$inferSelect): Automation {
  return {
    ...r,
    triggerType: r.triggerType as Automation["triggerType"],
    webhookProvider: r.webhookProvider as Automation["webhookProvider"],
    triggerFilter: (r.triggerFilter as Automation["triggerFilter"]) ?? null,
    webhookToken: r.webhookToken ?? null,
    lastRunAt: r.lastRunAt ? toIso(r.lastRunAt) : null,
    lastRunSessionId: r.lastRunSessionId ?? null,
    lastRunStatus: (r.lastRunStatus as Automation["lastRunStatus"]) ?? null,
    lastRunError: r.lastRunError ?? null,
    createdAt: toIso(r.createdAt),
    updatedAt: toIso(r.updatedAt),
  }
}

function isoCloseCheck(value?: string | null) {
  return value == null ? null : new Date(value).toISOString()
}

function mapSessionPullRequest(r: typeof sessionPullRequestsTable.$inferSelect): SessionPullRequest {
  return {
    ...r,
    // Rows from before session_ids existed know only their current owner.
    sessionIds: r.sessionIds.includes(r.sessionId) ? r.sessionIds : [...r.sessionIds, r.sessionId],
    status: r.status as SessionPullRequest["status"],
    closeCheckAt: r.closeCheckAt?.toISOString() ?? null,
    updatedAt: toIso(r.updatedAt),
  }
}

function mapUser(r: typeof usersTable.$inferSelect): DirectoryUser {
  return {
    ...r,
    createdAt: toIso(r.createdAt),
    lastSignInAt: r.lastSignInAt ? toIso(r.lastSignInAt) : null,
    emailVerified: r.emailVerified ?? undefined,
  }
}

function userRow(user: DirectoryUser): typeof usersTable.$inferInsert {
  return {
    ...user,
    createdAt: new Date(user.createdAt),
    lastSignInAt: user.lastSignInAt ? new Date(user.lastSignInAt) : null,
  }
}
