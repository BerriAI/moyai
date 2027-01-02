import { alwaysLoadTools } from "@moyai/shared"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { buffer } from "node:stream/consumers"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { serveMcp } from "@moyai/shared/mcp-http"
import { ArtifactPublication, GitRepoName, MOYAI_API_METHODS, MOYAI_API_ROUTE_SLUG_LIMIT, type Outcome, OutcomeMetricSchema, OutcomePointSchema, OUTCOME_LIMITS, readableTitle, toolErrorContent,
  type MoyaiApiDenialClass, type MoyaiApiNotFoundClass, type OrchestrationToolErrorClass, type Run, type Session, type SessionEvent } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { MoyaiApiDenial, Store } from "../db/store.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import { acpPeerToken, internalMcpGrant } from "../runtime/delegation-access.js"
import { steeringOperationId } from "../runtime/steering.js"
import { botChildKey, sameChildSettings, taskFollowupPrefix } from "../runtime/tasks.js"
import { AgentDiscoveryFailed, AgentNotAccessible, listGatewayAgents, sendAgentMessage } from "../gateway/agents.js"
import { A2AGatewayError, sendGatewayDelegation, signDelegation, type A2AGatewayOptions } from "../gateway/a2a-gateway.js"
import { PARENT_FILE_LIMITS, parentFilePaths, startWithParentFiles, withParentFilesNote, type ParentFileStore } from "../runtime/parent-files.js"
import { canUseBot } from "../runtime/bot-access.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { canReachBot, hiddenBots, reachableSessions } from "../runtime/incognito.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { AutomationService } from "../runtime/automation-service.js"
import { PlatformToolRegistry, platformToolCatalog, resolveCallerRole } from "../runtime/platform-tools.js"
import { CountMetricInput, SetOutcomeInput, type OutcomeService } from "../runtime/outcomes.js"
import { isChatSurfaceId } from "../agentchat/types.js"
import { ownerTools, SessionWakeError } from "../runtime/session-wakes.js"
import { injectAsUser, usesDirectory, type AuthUser } from "../auth/auth.js"
import { findDirectoryUser, isActiveDirectoryUser } from "../auth/accounts.js"
import { getActiveRecordingSpan } from "../telemetry.js"
import { createAutomationInput, updateAutomationInput } from "./automation-inputs.js"
import { terminalSessionLookup, terminalSessionLookupInstruction } from "./session-lookup-result.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { botStore } from "../plugins/bots/store.js"

const MAX_LIST_LIMIT = 50
const DEFAULT_LIST_LIMIT = 20
const MAX_MESSAGE_LIMIT = 50
const DEFAULT_MESSAGE_LIMIT = 20
const MAX_MESSAGE_CHARS = 4000
const MAX_TOTAL_CHARS = 24000
// A failed turn ends in an error event instead of a reply, so readers need it to tell a dead turn from a quiet one.
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "task_result", "error"])

// Bounded so one read_attached_file result can't crowd out the caller's context.
// A multiple of 3, so base64 chunks concatenate without padding in between.
export const ATTACHED_FILE_CHUNK_BYTES = 63 * 1024

const CHILD_WITHOUT_OWNER_ACCESS = "This child runs with the bot's own access, not the owner's GitHub account or connectors. "
  + "It may be unable to push, open or merge pull requests, or call the owner's tools, so do not make those the child's last step. "
  + "Ask it to commit locally and attach a git format-patch with attach_file (a git bundle when its commits include a merge, which format-patch leaves out), then apply that here with read_attached_file and publish from a turn that can."

/** Read from the started run, not the caller: a retried call can return a run an earlier turn started with other access. */
const botChildAccess = (run: Run) => run.initiatorUserId ? {} : { ownerAccess: false, note: CHILD_WITHOUT_OWNER_ACCESS }

const ORCHESTRATION_INSTRUCTIONS = [
  "You have access to Moyai platform-level tools filtered by this session's allowed features.",
  "Use list_automations, create_automation, update_automation, run_automation, and delete_automation (when available) to manage standalone scheduled or event-driven automations. Prefer create_automation over schedule_task for recurring or standalone automations, confirm the IANA timezone if unclear, and offer or run run_automation after creating to verify it works.",
  "You can manage child sessions. A turn you start in a child reports its result back to this session automatically when it finishes, so you can end your turn and resume then. Bot children inherit their bot’s instructions and report their first result.",
  "Use create_session to spawn a child session with its own sandbox, send_message to steer a running child mid-turn or start its next turn, get_session to check status and get its direct sandbox ACP endpoint, read_session to inspect its transcript, read_attached_file to read files it attached with attach_file (even after its sandbox paused; apply an attached git format-patch with git am instead of redoing the work), interrupt_session to stop an active turn, and delete_session to remove an idle child.",
  "Use list_bots and delegate_to_bot to hand work to configured bots.",
  "Use schedule_task for a requested short-lived follow-up in this session. Return after scheduling. List and cancel tasks in this session only. Never create a recurring task unless requested.",
  "Unlike turn-local shell monitors, schedule_task and watch (when available) survive sandbox restarts. Use schedule_task to check external review bots: pr_comment watches only match registered Moyai collaborators.",
  "When the user asks you to pursue an objective persistently until completion (for example a !goal or /goal message), or to keep working for a stated amount of time (\"work on this for 3 hours\"), call goal_create once with the objective and externally checkable acceptance criteria — pass maxHours when they gave a time box — then end every working turn with goal_update; the server re-wakes this session until the goal is done, blocked on the owner, cancelled, or past an explicitly requested budget. The owner controls it with !goal status, pause, resume and cancel.",
  "For direct sandbox-to-sandbox ACP calls, call get_session to obtain the target's acp.url and Bearer token, then POST JSON-RPC 2.0 methods (initialize, session/status, session/steer, session/cancel) or GET acp.eventsUrl.",
].join(" ")

const TITLE_INSTRUCTIONS = "Once you understand a new session's task, after reading any linked issue or PR, call set_session_title with a 2 to 6 word title that says what the work is, such as \"Fix Slack session titles\". Keep it current: call it again when the goal of the work changes, for example when a question turns into a fix or the user redirects the session. Do not rename for progress updates, and never more than once per turn."

const NEEDS_YOU_INSTRUCTIONS = "Before you end a turn that leaves the user something to do before you can continue, such as answering a question, making a choice or granting access, call set_needs_you with one short line saying what, such as \"Pick whether removed members stay removed\". It shows on their board, and their next message clears it. Skip it when the work is done, when an open pull request only awaits review or merge, or when your result goes to a parent session. If a later turn settles it without them, call it with an empty reason."

const NEXT_STEPS_INSTRUCTIONS = "When you end a turn with the work done and clear follow-up work remains, call set_next_steps with up to three tasks the user could start next, each a short instruction you could act on as written, such as \"Add tests for the retry path\". They show as one-tap suggestions above the composer until the user's next message. Skip it when nothing obvious follows or when you called set_needs_you."

const OUTCOME_INSTRUCTIONS = "A bot has one outcome: what it is for, tracked as one number over time. Use set_outcome to choose or change it when its owner asks, count_metric when a piece of work is finished, record_metric for a reading such as a total or a level, and outcome_state to see how it is going."

function textResult(data: unknown, failure?: OrchestrationToolErrorClass | `orchestration.moyai_api.${string}`, message = "") {
  return {
    content: [
      ...(failure ? [toolErrorContent(failure, message)] : []),
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
    ],
    ...(failure ? { isError: true } : {}),
  }
}

function summarizeSession(session: Session) {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    parentSessionId: session.parentSessionId,
    botId: session.botId,
    harnessId: session.harnessId,
    blueprintId: session.blueprintId,
    modelId: session.modelId,
    hasSandbox: Boolean(session.sandboxEndpoint && session.writerEpoch > 0),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  }
}

function collectDescendantIds(rootId: string, sessions: Session[]): Set<string> {
  const byParent = new Map<string, string[]>()
  for (const s of sessions) {
    if (!s.parentSessionId) continue
    const list = byParent.get(s.parentSessionId) ?? []
    list.push(s.id)
    byParent.set(s.parentSessionId, list)
  }
  const descendants = new Set<string>()
  const queue = [...(byParent.get(rootId) ?? [])]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (descendants.has(id)) continue
    descendants.add(id)
    for (const childId of byParent.get(id) ?? []) queue.push(childId)
  }
  return descendants
}

function canAccessTarget(caller: Session, target: Session, allOwned: Session[], restricted: boolean): boolean {
  if (target.userId !== caller.userId) return false
  if (restricted) {
    return target.id === caller.id || collectDescendantIds(caller.id, allOwned).has(target.id)
  }
  return true
}

function messageText(event: SessionEvent): string {
  const text = event.kind === "error"
    ? typeof event.payload.message === "string" ? event.payload.message : ""
    : typeof event.payload.text === "string"
      ? event.payload.text
      : typeof event.payload.summary === "string"
        ? event.payload.summary
        : ""
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}... [truncated]` : text
}

const MAX_API_RESPONSE_CHARS = 24000

// Route errors can reflect request or upstream data. Only relay known public denial and not-found text.
const apiDenialClasses = new Map<string, MoyaiApiDenialClass>([
  ["Allow this channel before joining.", "slack_channel_not_allowed"],
  ["Choose a public channel in this workspace.", "slack_public_channel_only"],
  ["Your role does not include configuring workload identity.", "role_permission_missing"],
  ["Your role does not include configuring GitHub.", "role_permission_missing"],
  ["Your role does not include managing gateway options.", "role_permission_missing"],
  ["Your role does not include managing teams.", "role_permission_missing"],
  ["Your role does not include managing the Slack workspace.", "role_permission_missing"],
  ["Your role does not include this permission.", "role_permission_missing"],
  ["Only admins can manage PostHog feedback.", "role_permission_missing"],
  ["Only admins can manage runtime settings.", "role_permission_missing"],
  ["Only admins can manage sandbox plugins.", "role_permission_missing"],
  ["Only admins can manage the Microsoft Teams bot.", "role_permission_missing"],
  ["Only a gateway admin can set up this connector.", "role_permission_missing"],
])

const apiNotFoundClasses = new Map<string, MoyaiApiNotFoundClass>([
  ["Session not found", "session_not_found"],
  ["This folder does not exist in the workspace.", "folder_not_found"],
  ["This file does not exist in the workspace.", "file_not_found"],
  ["Bot not found", "bot_not_found"],
  ["Parent session not found", "parent_session_not_found"],
  ["Project not found", "project_not_found"],
])

function knownApiReason<Cause>(body: string, classes: ReadonlyMap<string, Cause>) {
  if (body.length > MAX_API_RESPONSE_CHARS) return
  try {
    const data: unknown = JSON.parse(body)
    if (!data || typeof data !== "object") return
    for (const reason of [Reflect.get(data, "error"), Reflect.get(data, "message")]) {
      if (typeof reason !== "string") continue
      const cause = classes.get(reason)
      if (cause) return { cause, reason }
    }
  } catch { /* not JSON */ }
}

function apiDenialKey(runId: string, method: string, url: string, body?: Record<string, unknown>) {
  const request = JSON.stringify([runId, method, url, body], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, Reflect.get(value, key)])) : value)
  return createHash("sha256").update(request).digest("hex")
}

/**
 * Routes the agent may not call through moyai_api: platform internals,
 * sign-in, browser OAuth redirects, live streams, entering secrets,
 * sign-in-method-specific gateway settings, and deciding the approvals that
 * gate the agent itself.
 */
const BLOCKED_API_ROUTES: Array<{ method?: string, pattern: RegExp }> = [
  { pattern: /^\/api\/internal(\/|$)/ },
  { pattern: /^\/api\/auth(\/|$)/ },
  // Approving an MCP client gives it lasting access, so only the owner can do it.
  { pattern: /^\/api\/mcp(\/|$)/ },
  { pattern: /^\/api\/github\/(oauth|install)\// },
  { pattern: /^\/api\/integrations\/connectors\/[^/]+\/oauth\// },
  { method: "PUT", pattern: /^\/api\/integrations\/mcps\/[^/]+\/(credential|oauth-client)$/ },
  { method: "PUT", pattern: /^\/api\/bots\/[^/]+\/secrets$/ },
  // These branch on how the owner signed in (SSO subject vs password), which
  // the acting identity doesn't carry, so they stay in the web app.
  { pattern: /^\/api\/settings\/gateway-key$/ },
  { pattern: /^\/api\/management$/ },
  { pattern: /^\/api\/integrations\/gateway-(models|providers|model-catalog)(\/|$)/ },
  // Counts pages people open, so agents must not add to it.
  { pattern: /^\/api\/usage\/page$/ },
  { method: "POST", pattern: /^\/api\/approvals\/[^/]+\/decide$/ },
  { method: "GET", pattern: /^\/api\/sessions\/stream$/ },
  { method: "GET", pattern: /^\/api\/sessions\/[^/]+\/events$/ },
]

function blockedApiRoute(method: string, pathname: string) {
  return BLOCKED_API_ROUTES.some(rule => (!rule.method || rule.method === method) && rule.pattern.test(pathname))
}

export function apiTarget(method: string, path: string): { url: string } | { error: string } {
  let url: URL
  try { url = new URL(path, "http://moyai.invalid") } catch { return { error: "Invalid path." } }
  const pathname = url.pathname.toLowerCase()
  if (url.origin !== "http://moyai.invalid" || !pathname.startsWith("/api/")) return { error: "Path must start with /api/." }
  if (/%2e|%2f|%5c|\/\//.test(pathname)) return { error: "Path must not contain encoded separators." }
  // The router decodes the path, so /%73ecrets reaches the same route as /secrets.
  let decoded = pathname
  try { decoded = decodeURIComponent(pathname).toLowerCase() } catch { return { error: "Invalid path." } }
  if (blockedApiRoute(method, decoded)) return { error: "This route isn't available to agents. Ask the owner to use the Moyai web app." }
  return { url: `${url.pathname}${url.search}` }
}

/**
 * Builds the classified failure for a moyai_api call: the route template with
 * raw IDs normalized to :id, and an error class carrying method + route slug
 * plus the HTTP status, or "failed" when no HTTP response exists.
 */
export function moyaiApiFailure(method: string, routePattern: string | undefined, outcome: number | "failed", cause?: MoyaiApiDenialClass | MoyaiApiNotFoundClass) {
  const route = routePattern?.startsWith("/api/") ? routePattern.replace(/:[^/]+|\*/g, ":id") : "/api/unknown"
  const slug = route.slice("/api/".length).toLowerCase().replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "").slice(0, MOYAI_API_ROUTE_SLUG_LIMIT) || "unknown"
  return { route, errorClass: `orchestration.moyai_api.${method.toLowerCase()}.${slug}.${(outcome === 403 || outcome === 404) && cause ? `${cause}.` : ""}${outcome}` as const }
}

function apiDenialResult(method: string, { route, reason, errorClass }: MoyaiApiDenial, actingRole: AuthUser["role"], cached = false) {
  const message = `${method} ${route} returned HTTP 403. ${reason} Acting role: ${actingRole}. Do not retry this request unchanged unless access has been fixed.`
  return textResult({ error: message, route, status: 403, reason, actingRole, ...(cached && { cached }) }, errorClass, message)
}

function apiRoutes(app: FastifyInstance) {
  const routes: string[] = []
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const match = /(\/api\/\S*) \(([^)]+)\)/.exec(line)
    if (!match) continue
    const methods = match[2].split(",").map(method => method.trim())
      .filter(method => ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) && !blockedApiRoute(method, match[1].toLowerCase()))
    if (methods.length) routes.push(`${methods.join(",")} ${match[1]}`)
  }
  return routes.sort()
}

async function actingAs(store: Store, config: AppConfig, caller: Session): Promise<AuthUser | null> {
  const account = await findDirectoryUser(store, caller.userId)
  if (account) {
    if (account.disabled) return null
    return { id: caller.userId, email: account.email, name: account.name, role: account.role, teamId: caller.teamId ?? account.teamId }
  }
  if (usesDirectory(config)) return null
  return { id: caller.userId, email: "", name: "", role: config.authMode === "dev" ? "admin" : "member", teamId: caller.teamId ?? null }
}

export function registerOrchestration(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
  automations?: AutomationService,
  outcomes?: OutcomeService,
  /** Whether the person behind a bot's Slack thread may still use it. */
  slackAccess?: (session: Session, source: Record<string, string>) => Promise<boolean>,
  a2aGateway?: A2AGatewayOptions,
) {
  const apiRoute = new AsyncLocalStorage<{ pattern?: string }>()
  app.addHook("onSend", async (request, _reply, payload) => {
    const target = apiRoute.getStore()
    if (target) target.pattern ??= request.routeOptions.url
    return payload
  })

  app.post<{ Params: { runId: string } }>("/api/internal/orchestration/:runId", async (request, reply) => {
    const { runId } = request.params
    const grant = internalMcpGrant(config, "orchestration", runId, request.headers.authorization)
    if (!grant) return reply.code(401).send()
    const live = await activeCredentialGrant(store, grant, { creatorOptional: true })
    if (!live) return reply.code(403).send()
    const { run, session: caller } = live
    const principal = run.initiatorUserId
    if (!caller || !principal || caller.userId !== principal) return reply.code(403).send()
    // A turn can outlive its person's account. Scheduled runs go on without the owner's credentials.
    const active = !usesDirectory(config) || await isActiveDirectoryUser(store, principal)
    if (!active && run.initiatorSource !== "automation") return reply.code(403).send()

    // A background turn can delegate, but cannot borrow another session's
    // interactive permissions through steering, peer ACP or a nested child.
    const turn = await store.turnStart(caller.id, run.id)
    const background = turn?.background === true
    // A live Slack steer leaves the opening event unchanged. Recheck the
    // participant grants on each MCP request, including calls after tools/list.
    const source = turn?.source as Record<string, string> | undefined
    const shared = Boolean(source && (!isChatSurfaceId(source.kind) || !source.senderId || !source.linkId || source.ownerId))
      || (await store.listGatewayGrants(`slack:turn:${run.id}:participant:`)).length > 0
    // Keep delegated turns inside their own subtree so they cannot steer a
    // root session into exercising the owner's account permissions.
    const delegated = Boolean(caller.parentSessionId || turn?.taskOrigin || shared)
    const restricted = background || !!caller.botId || delegated
    // The web API reads the owner's saved memory and past sessions, which an unpersonalized chat leaves out.
    const canCallApi = !!turn && !restricted && !caller.unpersonalized
    // Work someone else wrote for a bot's automation sees that bot, not the owner's other bots, automations and outcomes.
    // Archiving the bot leaves the run going, so this doesn't depend on the bot being enabled.
    const seesBot = await BotPolicy.botsInSight(store, caller)
    // A child session works with the same permissions as the turn that spawned
    // it. A calling turn that holds the owner's gateway MCP grant — the
    // owner's live turn anywhere in the tree, an owner-authorized interactive
    // wake, the admitted automation or delegated task turn, or a child turn
    // that inherited the grant — passes it to the turns it starts in its
    // children. Shared or participant-steered turns and turns that never held
    // the grant delegate nothing, and bot turns delegate only for the bot's
    // owner.
    const callerOrigin = turn?.taskOrigin as { delegateMcp?: boolean; automationId?: string } | undefined
    // A live turn from another chat surface doesn't record whether the owner
    // allowed personal tools there, so it passes no grant to its children.
    const unrecordedTools = !background && !!source && isChatSurfaceId(source.kind) && source.kind !== "slack"
    const inheritMcp = !shared && !unrecordedTools
      && (!background
        || turn?.interactive === true
        || (run.initiatorSource === "automation" && caller.taskKey === run.operationKey)
        || callerOrigin?.delegateMcp === true)
      && (!caller.botId || (await BotPolicy.load(store, caller))?.isOwnedBy(principal) === true)
    // A caller whose turn holds the full interactive grant (a live turn or an
    // owner-authorized wake) passes that same level down; an automation task
    // turn or an already task-scoped child passes down the task-scoped grant.
    const inheritInteractive = inheritMcp && (!background || turn?.interactive === true)
    // The result of a child that the owner's own full-access turn started wakes
    // this session with that turn's access. Restricted, shared and delegated
    // turns leave their children's results unauthorized.
    const reportToParent: { parentRunId: string; ownerTurn?: true } = { parentRunId: run.id, ...(inheritInteractive && !delegated && { ownerTurn: true }) }
    // A turn that cannot mint that mark must not inject into a running child
    // turn that carries it, or its input would return here with the owner's access.
    const mayInject = async (target: Session, activeRunId?: string) => {
      if (reportToParent.ownerTurn || !activeRunId) return true
      const start = await store.turnStart(target.id, activeRunId)
      return (start?.reportToParent as { ownerTurn?: boolean } | undefined)?.ownerTurn !== true
    }
    // A grant delegated from the admitted automation task turn records the
    // automation id, so the child's turns keep acting for the creator — GitHub
    // relays, repositories and Slack included — the way the automation turn
    // itself does. Every use rechecks the automation and creator
    // (delegatedAutomationCreator), and the id chains to grandchildren.
    const automationGrantId = run.initiatorSource === "automation" && caller.taskKey === run.operationKey
      ? caller.automationId
      : callerOrigin?.delegateMcp === true ? callerOrigin.automationId : undefined
    const childGrant = (targetIsBot: boolean) => inheritMcp && !targetIsBot
      ? {
          taskOrigin: { parentRunId: run.id, delegateMcp: true, agentStarted: true, ...(automationGrantId && { automationId: automationGrantId }) },
          initiator: { source: "web" as const, userId: principal },
          ...(inheritInteractive ? { interactive: true, background: false } : {}),
        }
      : {}
    // A bot owner's own live turn may hand its principal to the tasks it starts
    // (see BotPolicy.canDelegateOwnerAccess). Background, participant-steered
    // and task turns never pass it on.
    // An owner-authorized timer wake is background but still acts for the
    // owner (BotPolicy.keepsOwnerAccessOnScheduledWake), so its workers may
    // inherit that access too.
    const ownerWake = background && turn?.interactive === true
    const ownerTask = async () => {
      const source = run.initiatorSource
      if ((background && !ownerWake) || shared || turn?.taskOrigin || !caller.botId || (source !== "web" && source !== "slack")) return {}
      if (!(await BotPolicy.load(store, caller))?.canDelegateOwnerAccess(principal)) return {}
      return { delegateMcp: true, initiator: { source, userId: principal } }
    }
    const callerRole = resolveCallerRole(background, Boolean(caller.botId))
    const catalog = await platformToolCatalog(orchestrator.git)
    const registry = new PlatformToolRegistry(callerRole, undefined, catalog)
    const server = alwaysLoadTools(new McpServer(
      { name: "orchestration", version: "1.0.0" },
      { instructions: [
        ORCHESTRATION_INSTRUCTIONS,
        registry.allows("watch") ? "Use watch for GitHub events." : "",
        canCallApi && registry.allows("moyai_api")
          ? "For anything else the owner can do in the Moyai web app, such as creating or editing bots, profiles or admin settings, call moyai_api_routes and then moyai_api."
          : "",
        registry.allows("set_session_title") ? TITLE_INSTRUCTIONS : "",
        registry.allows("set_needs_you") ? NEEDS_YOU_INSTRUCTIONS : "",
        registry.allows("set_next_steps") ? NEXT_STEPS_INSTRUCTIONS : "",
        outcomes && caller.botId && registry.allows("count_metric") ? OUTCOME_INSTRUCTIONS : "",
      ].filter(Boolean).join(" ") },
    ))
    const registerTool = registry.registrar(server)

    const wakes = orchestrator.wakes
    const wakePrompt = z.string().trim().min(1).describe("Instructions for this session when it wakes. Include the goal and when to report back.")
    // rejectsInput: the call carries settings the service validates, so its 400
    // is about this call. A 400 from running a saved automation is not.
    async function scheduled(action: () => Promise<unknown>, rejectsInput = false) {
      try { return textResult(await action()) }
      catch (error) {
        const detail = error instanceof Error ? error.message : "Scheduling failed."
        if (!(error instanceof SessionWakeError)) {
          // The automation service says whose fault a refusal is with a status
          // code. Only what it cannot explain is a failed operation.
          const status = error instanceof Error && "statusCode" in error ? error.statusCode : undefined
          if (status === 400 && rejectsInput) {
            const message = "Fix the rejected input before calling this tool again. Do not retry the unchanged call."
            return textResult({ error: detail, retryable: false, message }, "orchestration.invalid_input", detail)
          }
          if (status === 403) return textResult({ error: detail, retryable: false }, "orchestration.scope_denied", detail)
          if (status === 404) return textResult({ error: detail, retryable: false }, "orchestration.not_found_or_inaccessible", detail)
          if (status === 409) return textResult({ error: detail }, "orchestration.operation_conflict", detail)
          return textResult({ error: detail }, "orchestration.operation_failed")
        }
        const message = error.errorClass === "orchestration.invalid_schedule"
          ? "Fix the rejected field before calling this tool again. Do not retry the unchanged call."
          : undefined
        return textResult({ error: detail, ...error.details, message }, error.errorClass, detail)
      }
    }

    // The owner's scheduled wake of their own personal session is told it keeps
    // the access of the conversation that scheduled it (enqueueWake), and that
    // conversation could manage automations. Bot, child, task, automation and
    // shared sessions, GitHub watch wakes and other background turns stay
    // read-only. The owner is still read from the wake's own run and turn, not
    // from the saved prompt.
    const ownerAutomationWake = ownerWake && !caller.botId && !delegated && !caller.isBotChat
      && !caller.taskKey && !caller.automationId
    // The owner's own live turn in their bot's chat manages that bot's
    // automations, and no others. Wakes, tasks, results and shared turns don't.
    const ownBotChat = !!caller.botId && caller.isBotChat === true && !background && !delegated
      && (run.initiatorSource === "web" || run.initiatorSource === "slack")
      && (await BotPolicy.load(store, caller))?.isPrivateChat === true
    const assertBotReach = async (...ids: (string | null | undefined)[]) => {
      const hidden = await hiddenBots(store, caller)
      if (ids.some(id => id && hidden.has(id)) || (ownBotChat && ids.some(id => id !== undefined && id !== caller.botId))) {
        throw Object.assign(new Error("Automation or bot not found."), { statusCode: 404 })
      }
    }
    const assertAutomation = async (id: string) => {
      const automation = await store.getAutomation(id)
      await assertBotReach(ownBotChat ? automation?.botId ?? null : automation?.botId)
    }
    if (automations && turn) {
      registerTool("list_automations", {
        title: "List automations",
        description: "List the standalone automations the session owner owns or that are shared with them, with schedule, timezone, next run, and last run status.",
        inputSchema: {},
      }, async () => scheduled(async () => {
        const result = await automations.listForUser(caller.userId, await reachableSessions(store, caller), await hiddenBots(store, caller), caller.teamId)
        return {
          // What others share ends with the account, even for a run that goes on.
          automations: result.automations.filter((auto) => (active || auto.ownerId === caller.userId) && seesBot(auto.botId)).map((auto) => ({
            // A turn that can edit automations may read what it edits.
            ...(restricted && !ownerAutomationWake && !(ownBotChat && auto.botId === caller.botId) ? {
              id: auto.id, name: auto.name, enabled: auto.enabled, triggerType: auto.triggerType,
              timezone: auto.timezone, cronExpression: auto.cronExpression, lastRunAt: auto.lastRunAt,
            } : auto),
            nextRunAt: result.nextRuns[auto.id] ?? null,
          })),
          // Owner-wide wake prompts reveal other sessions' titles and saved
          // instructions, so restricted or teammate-steered turns don't get them.
          ...(restricted ? {} : { sessionWakes: result.sessionWakes }),
        }
      }))
    }

    if (automations && turn && (!restricted || ownerAutomationWake || ownBotChat)) {
      const registerTool = ownerAutomationWake || ownBotChat
        ? new PlatformToolRegistry("interactive_user", new Set(["automations"]), catalog).registrar(server)
        : registry.registrar(server)
      registerTool("create_automation", {
        title: "Create automation",
        description: "Create a standalone scheduled (five-field cronExpression + IANA timezone), webhook, Slack or GitHub event automation that spawns a fresh session on each run.",
        inputSchema: createAutomationInput,
      }, async ({ botId, ...args }) => scheduled(async () => {
        // Here "no bot" can only mean this one.
        await assertBotReach(ownBotChat ? botId ?? undefined : botId)
        const automation = await automations.create(caller.userId, { ...args, botId: ownBotChat ? caller.botId : botId }, {
          harnessId: caller.harnessId,
          blueprintId: caller.blueprintId,
        })
        return {
          automation,
          nextRun: automations.nextRun(automation),
          webhookUrl: automations.webhookUrl(automation),
        }
      }, true))

      registerTool("update_automation", {
        title: "Update automation",
        description: "Update a standalone automation's name, instructions, schedule, timezone, bot, harness, model, reasoning effort, or pause/resume it. On an automation shared by someone else (another ownerId), changing anything beyond its name, schedule, concurrency or pause makes later runs use this user's access instead, so confirm that with them first, read the prompt and condition script you would take on, and send expectedUpdatedAt. The exception is one that runs a bot its owner lends: there the prompt, condition script, trigger and filter can change while runs keep using that bot.",
        inputSchema: updateAutomationInput,
      }, async ({ id, ...patch }) => scheduled(async () => {
        await assertAutomation(id)
        await assertBotReach(patch.botId)
        const automation = await automations.update(caller.userId, id, patch, caller.teamId)
        return { automation, webhookUrl: automation.webhookToken ? automations.webhookUrl(automation) : null }
      }, true))

      registerTool("delete_automation", {
        title: "Delete automation",
        description: "Delete a standalone automation this user owns or shared.",
        inputSchema: {
          id: z.string().trim().min(1).describe("Automation ID to delete."),
        },
      }, async ({ id }) => scheduled(async () => {
        await assertAutomation(id)
        return { deleted: await automations.remove(caller.userId, id, caller.teamId), id }
      }))

      registerTool("run_automation", {
        title: "Run automation now",
        description: "Trigger a standalone automation immediately and return the started session ID so you can verify it works. The session ID is null for one that runs as someone else.",
        inputSchema: {
          id: z.string().trim().min(1).describe("Automation ID to run now."),
        },
      }, async ({ id }) => scheduled(async () => {
        await assertAutomation(id)
        return automations.runNow(caller.userId, id, caller.teamId)
      }))
    }

    // The owner's own live turn may do anything the owner can do in the web
    // app. Requests replay through the same routes and permission checks the
    // UI uses, so admin settings stay admin-only.
    if (canCallApi) {
      registerTool("moyai_api_routes", {
        title: "List Moyai API routes",
        description: "List the Moyai web API routes moyai_api can call: bots, profiles, sessions, automations, outcomes, skills, models, approvals and admin settings.",
        inputSchema: {},
      }, async () => textResult({ routes: apiRoutes(app) }))

      registerTool("moyai_api", {
        title: "Call Moyai API",
        description: "Call a Moyai web API route as the session owner, exactly as the web app would. Use moyai_api_routes to discover routes. For example, POST /api/bots with {name, description, systemPrompt, modelId} creates a bot. A new bot has no connectors unless you send mcpAccess, and its automations use the Moyai GitHub App unless you send githubIdentity.",
        inputSchema: {
          method: z.enum(MOYAI_API_METHODS),
          path: z.string().trim().min(1).describe("Route path starting with /api/, with any query string, e.g. /api/bots?scope=mine."),
          body: z.record(z.unknown()).optional().describe("JSON request body for POST, PUT and PATCH."),
        },
      }, async ({ method, path, body }) => {
        const target = apiTarget(method, path)
        if ("error" in target) {
          return textResult({ error: target.error, cause: "invalid_route", allowed: "Call moyai_api_routes to list the routes this tool can reach." }, "orchestration.scope_denied")
        }
        const matched: { pattern?: string } = {}
        try {
          const user = await actingAs(store, config, caller)
          if (!user) {
            return textResult({
              error: "The session owner's account is unavailable.", cause: "owner_account_unavailable",
              allowed: "Ask the owner to sign in to Moyai again; this tool acts with their account.",
            }, "orchestration.scope_denied")
          }
          const denialKey = apiDenialKey(runId, method, target.url, body)
          const denied = await store.getMoyaiApiDenial(runId, denialKey)
          if (denied) return apiDenialResult(method, denied, user.role, true)
          const response = await apiRoute.run(matched, () => injectAsUser(user, headers => app.inject({
            method, url: target.url, headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
            ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
          })))
          if (response.statusCode === 403) {
            const detail = knownApiReason(response.body, apiDenialClasses)
            const { route, errorClass } = moyaiApiFailure(method, matched.pattern, 403, detail?.cause)
            const reason = detail?.reason ?? "The route did not report a specific access requirement."
            const denial = { route, reason, errorClass }
            await store.recordMoyaiApiDenial(runId, denialKey, denial).catch(() => {})
            return apiDenialResult(method, denial, user.role)
          }
          if (response.statusCode >= 400) {
            const status = response.statusCode
            const unmatched = status === 404 && !matched.pattern?.startsWith("/api/")
            const detail = status === 404 && !unmatched ? knownApiReason(response.body, apiNotFoundClasses) : undefined
            const { route, errorClass } = moyaiApiFailure(method, matched.pattern, status, unmatched ? "route_not_found" : detail?.cause)
            const explanation = unmatched ? "There is no Moyai API route for this method and path. Call moyai_api_routes to list the routes."
              : status === 404 ? detail?.reason ?? "The route exists, but what it looked up was not found." : ""
            const message = `${method} ${route} returned HTTP ${status}.${explanation && ` ${explanation}`}`
            return textResult({ error: message, route, status, ...(detail && { reason: detail.reason }) }, errorClass, message)
          }
          if (method !== "GET") await store.clearMoyaiApiDenials(runId).catch(() => {})
          let data: unknown = response.body
          try { data = JSON.parse(response.body) } catch { /* not JSON */ }
          const text = typeof data === "string" ? data : JSON.stringify(data)
          const result = { status: response.statusCode, body: text.length > MAX_API_RESPONSE_CHARS ? `${text.slice(0, MAX_API_RESPONSE_CHARS)}... [truncated]` : data }
          return textResult(result)
        } catch {
          const { route, errorClass } = moyaiApiFailure(method, matched.pattern, "failed")
          const message = `${method} ${route} failed without an HTTP response: the Moyai API could not complete the request.`
          return textResult({ error: message, route }, errorClass, message)
        }
      })
    }

    registerTool("schedule_task", {
      description: "Resume this session once or periodically. Choose one of delaySeconds, at or cron. For requested heartbeats use cron. "
        + "A timer scheduled in the owner's own conversation, from a turn that has the owner's access, keeps that access on every tick; the result carries a notice when it will not. Finish your turn after scheduling.",
      inputSchema: {
        prompt: wakePrompt,
        delaySeconds: z.number().int().positive().optional().describe("Seconds from now for a one-time check."),
        at: z.string().datetime({ offset: true }).optional().describe("One-time ISO 8601 timestamp with UTC offset."),
        cron: z.string().trim().min(1).optional().describe("Recurring five-field cron, e.g. 0 9 * * 1-5 for weekdays at 9am."),
        timezone: z.string().trim().min(1).optional().describe("IANA timezone for cron. Defaults to UTC."),
      },
    }, async ({ prompt, ...schedule }) => scheduled(() => wakes.schedule(caller, run, prompt, schedule)))

    registerTool("watch", {
      description: "Wake this session on comments from registered Moyai collaborators or completed CI suites on an accessible GitHub PR or GitLab MR. Like schedule_task, this watch survives sandbox restarts, unlike turn-local shell monitors. Use schedule_task to check external review bots. Requires that provider's webhook delivery.",
      inputSchema: {
        repository: GitRepoName,
        prNumber: z.number().int().positive(),
        event: z.enum(["pr_comment", "ci_completed"]),
        checkName: z.string().trim().min(1).optional().describe("CI only. Watch an exact check run name instead of whole check suites."),
        once: z.boolean().optional().describe("Stop after the first matching wake. Otherwise watch until PR close or cancellation."),
        prompt: wakePrompt,
      },
    }, async ({ prompt, ...watch }) => scheduled(async () => {
      const { provider } = await orchestrator.git.registry.route(watch.repository)
      if (!await provider.webhookSecret()) {
        throw new SessionWakeError("orchestration.webhook_unconfigured", `Configure the ${provider.label} webhook before adding watches.`)
      }
      return wakes.watch(caller, run, prompt, watch)
    }))

    registerTool("list_scheduled_tasks", {
      description: "List pending timers, recurring tasks and GitHub watches for this session.",
      inputSchema: {},
    }, async () => scheduled(() => wakes.list(caller, run)))

    registerTool("cancel_scheduled_task", {
      description: "Cancel a pending timer, recurring task or watch in this session. Already started work continues.",
      inputSchema: { id: z.string().uuid() },
    }, async ({ id }) => scheduled(() => wakes.cancel(caller, run, id)))

    const goals = orchestrator.goals
    registerTool("goal_create", {
      description: "Create this session's persistent goal: the user's objective plus acceptance criteria you can verify against external evidence (tests, PR state, files). The goal runs until it is met unless the user asked for a budget. Keep working it this turn, and end this and every later working turn with goal_update. One goal per session.",
      inputSchema: {
        objective: z.string().trim().min(1).max(2000).describe("The outcome the user asked for, in one or two sentences."),
        criteria: z.array(z.string().trim().min(1).max(500)).min(1).max(10)
          .describe("Externally checkable completion conditions. The goal is done only when every one verifiably passes."),
        intervalSeconds: z.number().int().positive().optional()
          .describe("Default seconds between checks (60..86400). Default 900."),
        maxTicks: z.number().int().positive().optional()
          .describe("Optional budget: maximum working turns. Only set it when the user asked for a cap; otherwise the goal runs until met."),
        maxHours: z.number().positive().optional()
          .describe("Optional budget: hours before the goal expires. Set it when the user asked to work for a stated amount of time (\"work on this for 3 hours\"); otherwise the goal runs until met. A time box is a request for that much work: use it, and do not report done minutes in because the criteria passed."),
      },
    }, async (params) => scheduled(() => goals.create(caller, run, params)))

    registerTool("goal_update", {
      description: "Report this session's goal state and let the server schedule the next check. Call it before ending every turn that worked the goal: status \"continue\" with a progress note, \"blocked\" with exactly what you need from the owner, or \"done\" once every criterion is passed with evidence. A done claim from a working turn schedules a separate verification turn that re-checks every criterion from scratch; the goal closes only when that turn also reports done. Finish your turn after calling it.",
      inputSchema: {
        status: z.enum(["continue", "blocked", "done"]),
        note: z.string().trim().min(1).max(4000)
          .describe("Progress made, the blocker, or the evidence each acceptance criterion passes."),
        nextCheckSeconds: z.number().int().positive().optional()
          .describe("Seconds until the next check when continuing (60..86400). Pick what the work actually needs."),
        criteria: z.array(z.object({
          index: z.number().int().min(1).describe("1-based criterion number from goal_status or the tick prompt."),
          status: z.enum(["pending", "passed", "failed"]),
          evidence: z.string().trim().min(1).max(1000).optional()
            .describe("The external check that proves the status (test run, PR state, file). Required to mark a criterion passed."),
        })).max(30).optional()
          .describe("Verification results for individual criteria. The server accepts status \"done\" only once every criterion is passed with evidence."),
      },
    }, async (params) => scheduled(() => goals.update(caller, run, params)))

    registerTool("goal_status", {
      description: "Read this session's persistent goal, if any.",
      inputSchema: {},
    }, async () => scheduled(async () => await goals.status(caller.id) ?? { goal: null }))

    registerTool("create_session", {
      title: "Create child session",
      description: "Create an isolated child session. Include a self-contained prompt to start it immediately. Pass files to give the child copies of files from your workspace (mocks, screenshots, specs); its sandbox cannot read yours.",
      inputSchema: {
        title: z.string().trim().min(1).max(200).optional().describe("Short title for the child session."),
        prompt: z.string().trim().min(1).optional().describe("Initial prompt to start immediately in the child session."),
        harnessId: z.string().trim().min(1).optional().describe("Harness override. Defaults to this session's harness."),
        blueprintId: z.string().trim().min(1).optional().describe("Blueprint override. Defaults to this session's blueprint."),
        modelId: z.string().trim().min(1).optional().describe("Model override. Defaults to this session's model."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional idempotency key so retries reuse the same child session and initial turn instead of creating duplicates."),
        files: z.array(z.string().trim().min(1).max(1024)).min(1).max(PARENT_FILE_LIMITS.files).optional()
          .describe(`Paths relative to your workspace root to copy into the child as attachments of its first message. Requires prompt. Up to ${PARENT_FILE_LIMITS.files} image, PDF, ZIP, text or source files, ${PARENT_FILE_LIMITS.fileBytes / 1024 / 1024} MiB each and ${PARENT_FILE_LIMITS.totalBytes / 1024 / 1024} MiB in total.`),
      },
    }, async ({ title, prompt: brief, harnessId, blueprintId, modelId, operationKey, files }) => {
      let paths: string[] | undefined
      try {
        paths = files && parentFilePaths(files)
      } catch (error) {
        return textResult({ error: (error as Error).message }, "orchestration.operation_failed")
      }
      if (paths && !brief) return textResult({ error: "files requires a prompt." }, "orchestration.operation_failed")
      const prompt = brief && paths ? withParentFilesNote(brief, paths) : brief
      const owner = { id: caller.userId, teamId: caller.teamId }
      const parentFiles: ParentFileStore = {
        read: async path => orchestrator.sharedWorkspaceFile((await store.getSession(caller.id)) ?? caller, path),
        draft: (file, bytes) => store.attachments.draft(owner, file, bytes, { staged: true }),
        discard: id => store.attachments.discard(owner, id),
      }
      // Only a run whose opening message was recorded counts as started; a partial admission does not.
      const startedTurn = async (sessionId: string, key: string) => {
        const existing = await store.findRunByOperationKey(sessionId, key)
        return !!existing && !!(await store.turnStart(sessionId, existing.id))
      }
      const settings = {
        title: title ?? ((brief && readableTitle(brief, 80)) || "Child session"),
        harnessId: harnessId ?? caller.harnessId,
        blueprintId: blueprintId ?? caller.blueprintId,
        modelId: modelId ?? caller.modelId,
      }
      let child: Session | undefined
      try {
        if (caller.botId) {
          const bot = await botStore(store).getBot(caller.botId)
          if (!bot?.enabled || bot.ownerId !== caller.userId || !bot.maxChildSessions || run.operationKey.startsWith(taskFollowupPrefix)) {
            // Name the capability that is missing so the caller can pick the
            // allowed path instead of retrying the same denied call.
            // A follow-up turn stays denied whatever the child session limit is.
            const cause = !bot?.enabled || bot.ownerId !== caller.userId ? "bot_unavailable"
              : run.operationKey.startsWith(taskFollowupPrefix) ? "followup_turn" : "bot_child_sessions_disabled"
            const allowed = cause === "bot_child_sessions_disabled"
              ? "Ask the owner to raise the bot's child session limit, or do the work inline in this turn."
              : cause === "followup_turn" ? "An automatic follow-up turn cannot start new background tasks. Do the work inline in this turn."
              : "The bot behind this session is disabled or owned by another account. Do the work inline in this turn."
            return textResult({ error: "This turn cannot start background tasks.", cause, allowed }, "orchestration.scope_denied")
          }
          if (!prompt) {
            const prepared = await orchestrator.prepareBotChild(caller, bot, settings, operationKey)
            return textResult({ session: summarizeSession(prepared), run: null })
          }
          const delegation = await ownerTask()
          const started = await startWithParentFiles(paths, parentFiles, async () => {
            if (!operationKey) return false
            const key = botChildKey(caller.id, operationKey)
            const previous = await store.findTask(key)
            return !!previous && await startedTurn(previous.id, key)
          }, uploads => orchestrator.startTask({
            userId: caller.userId, teamId: caller.teamId, parentSessionId: caller.id, parentRunId: run.id,
            bot, child: settings, prompt, operationKey, ...delegation, ...(uploads && { uploads }),
          }))
          if (!started) return textResult({ error: "This bot has reached its background task limit." }, "orchestration.task_limit")
          return textResult({
            session: summarizeSession(started.session), run: { id: started.run.id, status: started.run.status },
            ...(started.deduplicated && { deduplicated: true }),
            // Say so now: a brief that ends in a push strands the child's work in its sandbox.
            ...botChildAccess(started.run),
          })
        }
        child = await orchestrator.createSession({
          userId: caller.userId,
          teamId: caller.teamId,
          parentSessionId: caller.id,
          botId: caller.botId,
          ...settings,
          ...(operationKey ? { conversation: { key: `orch-create:${caller.id}:${operationKey}` } } : {}),
        })
        if (operationKey) {
          if (!sameChildSettings(child, settings)) {
            return textResult({
              error: `operationKey "${operationKey}" was already used with different create_session parameters.`,
            }, "orchestration.operation_conflict")
          }
          if (!prompt) {
            const existingRuns = await store.listRuns(child.id)
            if (existingRuns.some((r) => r.operationKey === `orch-create:${operationKey}`)) {
              return textResult({
                error: `operationKey "${operationKey}" was already used with a prompt.`,
              }, "orchestration.operation_conflict")
            }
          }
        }
        let initialRun: { id: string; status: string } | null = null
        let deduplicated = false
        if (prompt) {
          const turnKey = operationKey ? `orch-create:${operationKey}` : `orch-create-${randomUUID()}`
          const created = child
          const started = await startWithParentFiles(paths, parentFiles,
            async () => !!operationKey && await startedTurn(created.id, turnKey),
            uploads => orchestrator.startWebTurn({
              sessionId: created.id,
              prompt,
              ...(uploads && { uploads }),
              modelId: created.modelId,
              operationKey: turnKey,
              userId: caller.userId,
              teamId: caller.teamId,
              interactive: !restricted, background,
              reportToParent,
              ...childGrant(!!created.botId),
            }))
          if (started) {
            if (operationKey && started.deduplicated && started.run.prompt !== prompt) {
              return textResult({
                error: `operationKey "${operationKey}" was already used with a different prompt.`,
              }, "orchestration.operation_conflict")
            }
            initialRun = { id: started.run.id, status: started.run.status }
            deduplicated = started.deduplicated
          }
        }
        const fresh = (await store.getSession(child.id).catch(() => null)) ?? child
        return textResult({
          session: summarizeSession(fresh),
          run: initialRun,
          ...(deduplicated ? { deduplicated: true } : {}),
        })
      } catch (error) {
        if (child && !operationKey) {
          await orchestrator.deleteSession(child.id).catch(() => {})
        }
        return textResult({
          error: error instanceof Error ? error.message : String(error),
          ...(child && operationKey ? { session: summarizeSession(child) } : {}),
        }, "orchestration.operation_failed")
      }
    })

    registerTool("list_sessions", {
      title: "List sessions",
      description: "List sessions in your scope (direct children, all descendants, or all owned sessions).",
      inputSchema: {
        scope: z.enum(["children", "descendants", "all"]).optional().describe("Which sessions to list. Defaults to 'children'."),
        query: z.string().trim().max(200).optional().describe("Optional title filter."),
        limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional().describe("Max sessions to return (default 20)."),
      },
    }, async ({ scope = "children", query, limit = DEFAULT_LIST_LIMIT }) => {
      const owned = await reachableSessions(store, caller)
      const descendants = collectDescendantIds(caller.id, owned)
      const effectiveScope = restricted && scope === "all" ? "descendants" : scope
      const needle = query?.toLowerCase()
      const filtered = owned
        .filter((s) => {
          if (effectiveScope === "children") return s.parentSessionId === caller.id
          if (effectiveScope === "descendants") return descendants.has(s.id)
          return true
        })
        .filter((s) => !needle || s.title.toLowerCase().includes(needle))
        .slice(0, limit)
      return textResult({
        callerSessionId: caller.id,
        scope: effectiveScope,
        sessions: filtered.map(summarizeSession),
      })
    })

    registerTool("set_session_title", {
      title: "Set session title",
      description: "Set this session's sidebar title to a short summary of the work (2 to 6 words). Call it again when the goal of the work changes so the title stays current. Never replaces a title the user chose.",
      inputSchema: {
        title: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]+$/).describe("Short title, for example \"Fix Slack session titles\"."),
      },
    }, async ({ title }) => {
      const current = await store.getSession(caller.id)
      if (!current) return textResult({ error: "Session not found." }, "orchestration.not_found_or_inaccessible")
      if (current.titleEdited) return textResult({ updated: false, title: current.title, reason: "This session already has a chosen title." })
      // A task or child keeps the title it was created with: create_session retries match on it,
      // and a bot chat takes the bot's name back each time it reopens.
      if (current.parentSessionId || current.taskKey || current.isBotChat) return textResult({ updated: false, title: current.title, reason: "This session's title is set by whoever started it." })
      const clean = readableTitle(title, 80)
      if (!clean) return textResult({ error: "Title has no readable text." }, "orchestration.invalid_target", "Title has no readable text.")
      // Agent titles leave titleEdited unset so a later call can keep the title current;
      // a rename by the user sets it and wins from then on.
      await store.updateSession(caller.id, { title: clean })
      return textResult({ updated: true, title: clean })
    })

    registerTool("set_needs_you", {
      title: "Set what this session needs from the user",
      description: "Say in one line what the user has to do before this session can continue. It puts the session under Needs you on their board until they reply. An empty reason clears it.",
      inputSchema: {
        reason: z.string().trim().max(140).regex(/^[^\x00-\x1f]*$/).describe("What the user has to do, for example \"Pick whether removed members stay removed\". Empty clears it."),
      },
    }, async ({ reason }) => {
      const needsYou = reason || null
      if (!await store.updateSession(caller.id, { needsYou })) return textResult({ error: "Session not found." }, "orchestration.not_found_or_inaccessible")
      return textResult({ needsYou })
    })

    registerTool("set_next_steps", {
      title: "Suggest what the user could start next",
      description: "Suggest up to three follow-up tasks when this turn's work is done. Each shows above the composer as a one-tap suggestion the user can send here or start as a new session, until their next message. An empty list clears them.",
      inputSchema: {
        steps: z.array(z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]*$/)).max(3)
          .describe("Short instructions you could act on as written, for example \"Add tests for the retry path\". Empty clears them."),
      },
    }, async ({ steps }) => {
      const nextSteps = steps.length ? [...new Set(steps)] : null
      if (!await store.updateSession(caller.id, { nextSteps })) return textResult({ error: "Session not found." }, "orchestration.not_found_or_inaccessible")
      return textResult({ nextSteps })
    })

    registerTool("get_session", {
      title: "Get session details",
      description: "Get a session's status, active run, direct children, and sandbox-to-sandbox ACP adapter endpoint when running. A not_found_or_inaccessible result is final; do not retry or poll that session ID.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id."),
      },
    }, async ({ sessionId }) => {
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({
          code: "not_found_or_inaccessible",
          retryable: false,
          message: "Session not found or inaccessible. Do not retry or poll this session ID.",
        })
      }
      const open = await store.openTurn(target.id)
      const children = owned.filter((s) => s.parentSessionId === target.id).map(summarizeSession)
      const endpoint = target.sandboxEndpoint?.replace(/\/+$/, "")
      const peer = open?.run
      const acp = !background && endpoint && target.writerEpoch > 0 && peer?.initiatorUserId === principal
        && peer.status === "running" && !peer.finishedAt && peer.writerEpoch === target.writerEpoch && peer.sandboxId === target.sandboxId && await mayInject(target, peer.id)
        ? {
            url: `${endpoint}/acp`,
            eventsUrl: `${endpoint}/acp/events`,
            token: acpPeerToken(config, target.id, target.writerEpoch, peer.id, principal),
          }
        : null
      return textResult({
        session: summarizeSession(target),
        activeRun: open?.run ? { id: open.run.id, status: open.run.status, startedAt: open.run.startedAt } : null,
        children,
        acp,
      })
    })

    registerTool("send_message", {
      title: "Send message or steer session",
      description: "Send a message to another session. If it has an active turn, steers it mid-turn when supported; otherwise starts a new turn.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
        prompt: z.string().trim().min(1).describe("Message or steering direction to send."),
        steerIfRunning: z.boolean().optional().describe("Attempt live mid-turn steering when running (default true)."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional idempotency key."),
        allowWithoutOwnerAccess: z.boolean().optional().describe("Start the turn even when it would run without the owner's access. Set it only after send_message refused for that reason and the work needs none of the owner's tools."),
      },
    }, async ({ sessionId, prompt, steerIfRunning = true, operationKey, allowWithoutOwnerAccess = false }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot send a message to the calling session itself." }, "orchestration.invalid_target")
      }
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        const failure = await store.sessionExists(sessionId)
          .then(exists => exists ? "orchestration.target_access_denied" : "orchestration.target_not_found")
          .catch(() => "orchestration.target_lookup_failed")
        getActiveRecordingSpan()?.setAttributes({
          "moyai.tool.name": "send_message",
          "moyai.tool.error.type": failure,
        })
        console.info(JSON.stringify({ message: "Orchestration send rejected", runId, failure }))
        return textResult({
          error: "Session not found.",
          message: "Do not retry this session ID. Call list_sessions to find a session in your scope.",
        }, "orchestration.not_found_or_inaccessible")
      }
      const key = operationKey ?? `orch-msg-${randomUUID()}`
      try {
        const inSubtree = collectDescendantIds(caller.id, owned).has(target.id)
        // The owner's own turn may ask another of their sessions, or their bot's
        // chat, to work with the access they would have by writing there. The
        // agent wrote the message, so taskOrigin keeps that turn from steering
        // further sessions or setting timers that carry the owner's access.
        const ownerMessage = !inSubtree && reportToParent.ownerTurn === true && await orchestrator.keepsOwnerAccess(store, target)
        const interactive = ownerMessage
          || (!background && (!target.botId || (!!caller.botId && (await BotPolicy.load(store, target))?.isPrivateChat === true)))
        // Steering is bound to the run that was checked, so a marked turn that
        // starts in between cannot receive this message.
        const activeRunId = steerIfRunning && interactive ? (await store.openTurn(target.id))?.run.id : undefined
        let steerOutcome: string | undefined
        if (activeRunId && await mayInject(target, activeRunId)) {
          const steered = await orchestrator.steerWebTurn({
            expectedRunId: activeRunId,
            sessionId: target.id,
            userId: caller.userId,
            teamId: caller.teamId,
            operationKey: key,
            prompt,
            modelId: target.modelId,
          })
          if (steered && steered.outcome === "injected") {
            return textResult({
              delivery: "steered",
              sessionId: target.id,
              run: { id: steered.activeRun.id, status: steered.activeRun.status },
            })
          }
          steerOutcome = steered?.outcome
        }
        // The owner's own turn can do this work itself or send it by a route
        // that keeps the owner's access, so a turn that would start without
        // it is refused here, before anything is queued. The boundary stays:
        // automation runs, tasks and other sessions' children get no access.
        // A message that may already have reached the session under this key
        // is left to the start below, which never sends it twice.
        const steeringId = steeringOperationId(target.id, key)
        const maybeSent = steerOutcome === "uncertain" || (!!operationKey && (
          !!await store.getGatewayGrant(steeringId) || await store.hasWebhookDelivery(steeringId)
          || !!await store.findRunByOperationKey(target.id, key)))
        if (reportToParent.ownerTurn === true && !inSubtree && !ownerMessage && !target.botId && !allowWithoutOwnerAccess && !maybeSent) {
          // The top of the target's tree can pass access down to it when it is one of the owner's own chats.
          let top = target
          for (let parent: Session | undefined; top.parentSessionId && (parent = owned.find(s => s.id === top.parentSessionId));) top = parent
          const relay = top.id !== target.id && !top.parentSessionId && await orchestrator.keepsOwnerAccess(store, top) ? top.id : undefined
          return textResult({
            error: `Not started. A turn in this session would run without the owner's access, so it would have no ${ownerTools(target)}${target.unpersonalized ? "" : ", and no connectors"}. `
              + `Access passes only to the owner's own chats and to sessions created under this one, and this session is ${target.automationId ? "an automation run" : target.parentSessionId ? "a child of another session" : "a task session"}.`,
            message: "If the work needs those tools, "
              + (relay ? `send the request to session ${relay}, the top of its tree, which can pass the owner's access down to it, or ` : "")
              + "ask the owner to message that session directly. To send work that needs none of them, call send_message again with allowWithoutOwnerAccess: true.",
          }, "orchestration.scope_denied")
        }
        const started = await orchestrator.startWebTurn({
          sessionId: target.id,
          parentRunId: target.parentSessionId === caller.id ? run.id : undefined,
          prompt,
          modelId: target.modelId,
          operationKey: key,
          userId: caller.userId,
          teamId: caller.teamId,
          interactive, background,
          // A turn started in a plain direct child reports its result back here.
          ...(target.parentSessionId === caller.id && !target.botId && !target.taskKey && { reportToParent }),
          // Sessions in the caller's own subtree inherit its grant.
          ...(inSubtree ? childGrant(!!target.botId) : {}),
          ...(ownerMessage && {
            taskOrigin: { parentRunId: run.id, agentStarted: true },
            initiator: { source: "web" as const, userId: principal },
          }),
          // A worker the owner's thread prepared starts with the same grant as one started immediately.
          ...(target.parentSessionId === caller.id && !!target.taskKey && { ownerDelegation: await ownerTask() }),
        })
        if (!started) {
          return textResult({ error: "Could not start a turn on the target session." }, "orchestration.operation_failed")
        }
        return textResult({
          // A worker prepared without a prompt gets its access here, when its first turn starts.
          ...(target.parentSessionId === caller.id && !!target.taskKey && botChildAccess(started.run)),
          delivery: "started",
          sessionId: target.id,
          run: { id: started.run.id, status: started.run.status },
          ...(!target.botId && !started.run.initiatorUserId && {
            notice: `This turn started without the owner's access, so it has no ${ownerTools(target)}${target.unpersonalized ? "" : ", and no connectors"}. `
              + "Access passes only from the owner's own turn, to the owner's own chats and sessions created under this one. If the task needs those tools, ask the owner to message that session directly, or its parent session to send the request.",
          }),
        })
      } catch (error) {
        return textResult({ error: error instanceof Error ? error.message : String(error) }, "orchestration.operation_failed")
      }
    })

    registerTool("read_session", {
      title: "Read session transcript",
      description: "Read conversation messages from a session in your scope, newest page by default. A user message with automatic: true is a scheduled wake or delegated result the platform queued, not something the person typed then; in Slack sessions its text repeats their earlier request. A message with role error is a turn that failed, with the failure shown in place of a reply. " + terminalSessionLookupInstruction,
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id."),
        limit: z.number().int().min(1).max(MAX_MESSAGE_LIMIT).optional().describe("Messages to return (default 20)."),
        beforeSeq: z.number().int().positive().optional().describe("Return messages strictly before this sequence number."),
      },
    }, async ({ sessionId, limit = DEFAULT_MESSAGE_LIMIT, beforeSeq }) => {
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return terminalSessionLookup()
      }
      const events = (await store.listEvents(target.id)).filter(
        // Rows with no readable text are dropped before paging, so one cannot fill a page and hide older messages.
        (event) => CONVERSATION_KINDS.has(event.kind) && (beforeSeq === undefined || event.seq < beforeSeq) && messageText(event) !== "",
      )
      const slice = events.slice(-limit)
      let remaining = MAX_TOTAL_CHARS
      const messages: Array<{ seq: number; role: string; text: string; createdAt: string; automatic?: true }> = []
      for (const event of slice.reverse()) {
        const text = messageText(event)
        if (messages.length > 0 && text.length > remaining) break
        remaining -= text.length
        messages.push({
          seq: event.seq,
          role: event.kind === "user_message" ? "user" : event.kind === "task_result" ? "task_result" : event.kind === "error" ? "error" : "assistant",
          text,
          createdAt: event.createdAt,
          ...(event.kind === "user_message" && event.payload.automatic === true && { automatic: true as const }),
        })
      }
      messages.reverse()
      const earliestSeq = messages[0]?.seq
      const hasMore = earliestSeq !== undefined && events.some((event) => event.seq < earliestSeq)
      return textResult({
        session: summarizeSession(target),
        messages,
        hasMore,
        nextBeforeSeq: hasMore ? earliestSeq : null,
      })
    })

    registerTool("read_attached_file", {
      title: "Read attached file",
      description: "List the files a session in your scope attached with attach_file, or read one by fileId. Attached files outlive the session's sandbox, so this works while it is paused. Use it to pick up a child's unpushed commits from an attached git format-patch file and apply them with git am instead of redoing the work (an attached git bundle, used when the commits include a merge, comes back base64: decode it to a file and git fetch from it, which moves no branch by itself; then, if the branch exists here, check it out and git merge --ff-only FETCH_HEAD, and if it does not, create it with git checkout -b <branch> FETCH_HEAD). Large files come back in chunks: when nextOffset is set, call again with that offset and concatenate the content.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id."),
        fileId: z.string().uuid().optional().describe("Attached file id from the listing. Omit to list the session's attached files."),
        offset: z.number().int().nonnegative().optional().describe("Byte offset to read from; pass the previous nextOffset."),
      },
    }, async ({ sessionId, fileId, offset = 0 }) => {
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({
          code: "not_found_or_inaccessible",
          retryable: false,
          message: "Session not found or inaccessible. Do not retry with this session ID.",
        })
      }
      if (!fileId) {
        const files = new Map<string, ArtifactPublication & { createdAt: string }>()
        for (const event of await store.listEvents(target.id)) {
          const parsed = event.kind === "artifact_published" ? ArtifactPublication.safeParse(event.payload) : undefined
          if (parsed?.success) files.set(parsed.data.id, { ...parsed.data, createdAt: event.createdAt })
        }
        return textResult({ session: summarizeSession(target), files: [...files.values()] })
      }
      const rawMeta = await store.lastPublication(target.id, "artifact_published", fileId)
      if (!rawMeta) {
        return textResult({
          sessionId: target.id,
          fileId,
          code: "file_not_found",
          retryable: false,
          message: "Attached file not found. Call read_attached_file without fileId to list this session's attached files.",
        })
      }
      const meta = ArtifactPublication.safeParse(rawMeta)
      if (!meta.success) return textResult({ error: "Attached file metadata is invalid." }, "orchestration.operation_failed")
      const file = await store.attachments.readImport(target.id, `artifact:${fileId}`)
      if (!file) return textResult({ error: "Attached file content is missing from storage." }, "orchestration.operation_failed")
      const bytes = await buffer(file.body)
      const binary = bytes.includes(0) || !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)
      let end = Math.min(bytes.length, offset + ATTACHED_FILE_CHUNK_BYTES)
      // Keep UTF-8 chunks on character boundaries so each one decodes cleanly.
      if (!binary) while (end < bytes.length && end > offset && (bytes[end]! & 0xc0) === 0x80) end--
      const chunk = bytes.subarray(Math.min(offset, bytes.length), end)
      return textResult({
        file: meta.data,
        offset,
        ...(binary ? { encoding: "base64", content: chunk.toString("base64") } : { encoding: "utf8", content: chunk.toString("utf8") }),
        ...(end < bytes.length ? { nextOffset: end } : {}),
      })
    })

    registerTool("interrupt_session", {
      title: "Interrupt active turn",
      description: "Interrupt the active turn in another session.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
      },
    }, async ({ sessionId }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot interrupt the calling session itself." }, "orchestration.invalid_target")
      }
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, "orchestration.not_found_or_inaccessible")
      }
      const interrupted = await orchestrator.interruptSession(target.id)
      return textResult({ sessionId: target.id, interrupted })
    })

    registerTool("delete_session", {
      title: "Delete session",
      description: "Delete an idle session in your scope.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
      },
    }, async ({ sessionId }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot delete the calling session itself." }, "orchestration.invalid_target")
      }
      const owned = await reachableSessions(store, caller)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, "orchestration.not_found_or_inaccessible")
      }
      try {
        const deleted = await orchestrator.deleteSession(target.id)
        return textResult({ sessionId: target.id, deleted })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A busy session is refused, not broken: say how to proceed. The 409 also covers
        // checkpointing, which interrupt_session cannot stop.
        if ((error as { statusCode?: number }).statusCode === 409) {
          return textResult({
            sessionId: target.id,
            deleted: false,
            code: "operation_conflict",
            retryable: true,
            message: `${message} If a turn is active, call interrupt_session first. If the session is saving a checkpoint, wait and retry.`,
          })
        }
        return textResult({ error: message }, "orchestration.operation_failed")
      }
    })

    const callerGateway = async (targetBotId?: string) => {
      if (!grant.revision || shared || caller.incognito || caller.unpersonalized || !await activeCredentialGrant(store, grant)) return
      if (caller.botId) {
        const policy = await BotPolicy.load(store, caller)
        if (!policy?.canUseGatewayFor(targetBotId) || !policy.isOwnedBy(principal) || policy.bot.incognito) return
      } else if (restricted) return
      return orchestrator.credentials.gateway.delegationRequest(principal, grant.revision)
    }

    registerTool("list_bots", {
      title: "List available bots",
      description: "List enabled Moyai bots and accessible AI Gateway agents.",
      inputSchema: {},
    }, async () => {
      const bots = (await botStore(store).listBots())
        .filter((bot) => bot.enabled && bot.ownerId === caller.userId && canReachBot(caller, bot) && seesBot(bot.id))
        .map((bot) => ({
          id: bot.id,
          name: bot.name,
          description: bot.description,
          harnessId: bot.harnessId,
          modelId: bot.modelId,
          maxChildSessions: bot.maxChildSessions,
        }))
      const request = await callerGateway()
      if (request) {
        try {
          const agents = await listGatewayAgents(request, await a2aGateway?.localAgents())
          return textResult({ bots: [...bots, ...agents.filter(agent => !agent.botId).map(agent => ({
            ...agent, id: `gateway:${agent.id}`, source: "gateway",
          }))] })
        } catch {
          return textResult({ bots, warning: "Gateway agents could not be loaded." })
        }
      }
      return textResult({ bots })
    })

    registerTool("delegate_to_bot", {
      title: "Delegate task to bot",
      description: "Start a Moyai child task, or send the explicit prompt to a gateway: agent and return its response or task ID.",
      inputSchema: {
        botId: z.string().trim().min(1).describe("Target enabled bot id (from list_bots)."),
        prompt: z.string().trim().min(1).describe("Self-contained task brief for the bot."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional deduplication key."),
      },
    }, async ({ botId, prompt, operationKey }) => {
      if (botId.startsWith("gateway:")) {
        const request = await callerGateway()
        if (!request) return textResult({ error: "No personal gateway access." }, "orchestration.not_found_or_inaccessible")
        const key = operationKey ?? randomUUID()
        try {
          const id = botId.slice("gateway:".length)
          const local = await a2aGateway?.localAgents().catch(() => { throw new AgentDiscoveryFailed() })
          const result = await sendAgentMessage(request, id, prompt, `${run.id}:${key}`, local)
          return textResult({ botId, via: "gateway", ...result })
        } catch (error) {
          if (error instanceof AgentDiscoveryFailed) {
            return textResult({ error: "Could not check gateway agents. No task was sent. Try again." }, "orchestration.operation_failed")
          }
          if (error instanceof AgentNotAccessible) {
            return textResult({ error: "Agent unavailable. Use an ID from list_bots." }, "orchestration.not_found_or_inaccessible")
          }
          return textResult({
            error: "The gateway task may already have started. Check access and status before retrying. Reuse this operationKey in this turn if the agent supports deduplication.",
            operationKey: key,
          }, "orchestration.operation_failed")
        }
      }
      const bot = await botStore(store).getBot(botId)
      if (!bot?.enabled || bot.ownerId !== caller.userId || !canReachBot(caller, bot)) {
        // One answer for a missing, disabled, unreachable or someone else's
        // bot, so the reply does not reveal which bots exist. It still names
        // the way out: a repeat of the same id can never succeed.
        const error = "Bot not found or disabled."
        return textResult({
          error,
          retryable: false,
          message: "Do not retry this botId. Call list_bots and pass an id from its result. You can only delegate to enabled bots you own; if the bot you want is not listed, tell the user instead of retrying.",
        }, "orchestration.not_found_or_inaccessible", error)
      }
      // When an admin configured an A2A gateway, bot-to-bot delegation goes
      // through it as an A2A message/send so gateway policy applies. The
      // signed assertion carries the owner and parent turn, and the inbound
      // A2A route runs the same admission checks startTask would here.
      // An incognito bot only takes work from its own sessions and is never
      // exposed over A2A, so its self-delegation stays in-process.
      if (caller.botId && a2aGateway && !bot.incognito) {
        // Fail closed: if the setting cannot be read, an in-process start
        // would skip the gateway policy the admin asked for.
        let gateway: Awaited<ReturnType<A2AGatewayOptions["current"]>>
        let agentId: string | undefined
        try {
          gateway = await a2aGateway.current()
          if (gateway) agentId = await a2aGateway.target(bot.id)
        } catch (error) {
          const reason = error instanceof A2AGatewayError
            ? error.message
            : "The A2A gateway settings could not be read. Try again."
          return textResult({ error: `The delegation was not started. ${reason}` }, "orchestration.operation_failed")
        }
        if (gateway) {
          const request = await callerGateway(bot.id)
          if (!request) {
            return textResult({ error: "The delegation was not started. This turn has no personal gateway access." }, "orchestration.operation_failed")
          }
          // Fixed before the call so a retry after an ambiguous failure can
          // reuse it and land on the same child task.
          const gatewayKey = operationKey ?? randomUUID()
          const signed = signDelegation(config.sessionSecret, {
            ownerId: caller.userId,
            teamId: caller.teamId ?? null,
            botId: bot.id,
            parentSessionId: caller.id,
            parentRunId: run.id,
            messageId: `${run.id}:${gatewayKey}`,
          })
          try {
            const result = await sendGatewayDelegation({ ...gateway, agentId }, signed, prompt, request)
            return textResult({ botId: bot.id, sessionId: result.taskId, status: result.state, via: "a2a-gateway" })
          } catch (error) {
            // The gateway may have forwarded the message before failing or
            // timing out, so the task may be running. Hand back the key: a
            // retry with it is deduplicated instead of starting a second task.
            return textResult({
              error: `${error instanceof Error ? error.message : String(error)} The task may still have started. To retry in this turn, pass this operationKey so it is not started twice.`,
              operationKey: gatewayKey,
            }, "orchestration.operation_failed")
          }
        }
      }
      try {
        const started = await orchestrator.startTask({
          userId: caller.userId,
          teamId: caller.teamId,
          bot,
          parentSessionId: caller.id, parentRunId: run.id,
          prompt,
          operationKey: operationKey ?? `orch-bot-${randomUUID()}`,
          // Only a live turn the owner started may hand the bot an
          // owner-checked principal. Background, task, issue, automation,
          // connector and participant-steered (shared) turns may not.
          ownerDelegated: !background && !shared && !turn?.taskOrigin
            && run.initiatorUserId === caller.userId && (run.initiatorSource === "web"
            || run.initiatorSource === "slack" || run.initiatorSource === "teams"),
          ...await ownerTask(),
        })
        if (!started) {
          return textResult({ error: "Could not delegate task to bot." }, "orchestration.operation_failed")
        }
        return textResult({
          botId: bot.id,
          sessionId: started.session.id,
          runId: started.run.id,
          status: started.session.status,
          deduplicated: started.deduplicated,
        })
      } catch (error) {
        return textResult({ error: error instanceof Error ? error.message : String(error) }, "orchestration.operation_failed")
      }
    })

    if (outcomes) {
      const service = outcomes
      // Bots only write to the outcome their session works on.
      const writable = async () => {
        const outcome = await service.forSession(caller)
        return outcome && outcome.botId === caller.botId && outcome.state !== "done" ? outcome : null
      }
      const noSessionOutcome = "This session isn't working on an outcome. Pass outcomeId, or call list_outcomes."
      const noOutcome = (message = noSessionOutcome) =>
        textResult({ error: message }, "orchestration.not_found_or_inaccessible", message)
      const invalidOutcomeInput = (error: string, field?: string) => {
        const message = "Fix the rejected input before calling this tool again. Do not retry the unchanged call."
        return textResult({ error, field, retryable: false, message }, "orchestration.invalid_input", error)
      }
      async function outcomeTool(action: () => Promise<unknown>, options?: { missing?: string; failed?: string }) {
        try {
          const result = await action()
          return result === null ? noOutcome(options?.missing ?? "Outcome not found or inaccessible.") : textResult(result)
        } catch (error) {
          if (!options?.failed && error instanceof Error && "statusCode" in error && error.statusCode === 400) {
            return invalidOutcomeInput(error.message, "field" in error && typeof error.field === "string" ? error.field : undefined)
          }
          return textResult({ error: options?.failed ?? (error instanceof Error ? error.message : String(error)) },
            "orchestration.operation_failed", options?.failed)
        }
      }
      async function readOutcome(
        tool: "outcome_state" | "read_feed", id: string | undefined, action: (outcome: Outcome) => Promise<unknown>,
      ) {
        const failed = tool === "read_feed" ? "Couldn't read the outcome feed." : "Couldn't read the outcome state."
        const reject = (failure: "orchestration.no_session_outcome" | "orchestration.target_not_found"
          | "orchestration.target_access_denied" | "orchestration.target_lookup_failed") => {
          getActiveRecordingSpan()?.setAttributes({ "moyai.tool.name": tool, "moyai.tool.error.type": failure })
          console.info(JSON.stringify({ message: "Orchestration outcome rejected", runId, tool, failure }))
          if (failure === "orchestration.target_lookup_failed") {
            const message = "Could not check which outcome to read due to a temporary lookup error. Retry shortly."
            return textResult({ error: failed, message, retryable: true }, "orchestration.operation_failed", failed)
          }
          const error = id ? "Outcome not found." : "This session isn't working on an outcome."
          const message = id ? "Do not retry this outcomeId. Call list_outcomes to find an outcome in your scope."
            : "Do not retry without outcomeId. Pass outcomeId or call list_outcomes."
          return textResult({ error, message, retryable: false }, "orchestration.not_found_or_inaccessible", error)
        }
        let outcome: Outcome
        try {
          const target = id ? await outcomeStore(store).getOutcome(id) : await service.forSession(caller)
          if (!target) return reject(id ? "orchestration.target_not_found" : "orchestration.no_session_outcome")
          if (id && (target.ownerId !== caller.userId || !seesBot(target.botId) || (await hiddenBots(store, caller)).has(target.botId))) {
            return reject("orchestration.target_access_denied")
          }
          outcome = target
        } catch {
          return reject("orchestration.target_lookup_failed")
        }
        return outcomeTool(() => action(outcome), { failed })
      }
      const outcomeId = z.string().trim().min(1).optional().describe("Outcome id. Defaults to the outcome this session works on.")

      registerTool("list_outcomes", {
        title: "List outcomes",
        description: "List the owner's outcomes with their bot, state and primary metric.",
        inputSchema: {},
      }, async () => outcomeTool(async () => {
        const hidden = await hiddenBots(store, caller)
        return { outcomes: (await service.list(caller.userId)).filter(outcome => !hidden.has(outcome.botId) && seesBot(outcome.botId)) }
      }))

      registerTool("outcome_state", {
        title: "Read outcome state",
        description: "Read an outcome: its statement and its metrics with recent points. Call this first on every check-in.",
        inputSchema: { outcomeId, recentPoints: z.number().int().min(1).max(200).optional().describe("Points per metric to return (default 12).") },
      }, async ({ outcomeId: id, recentPoints }) => readOutcome("outcome_state", id, outcome => service.state(outcome, recentPoints)))

      registerTool("read_feed", {
        title: "Read outcome feed",
        description: "Read an outcome's older feed posts, newest first. New progress goes in the bot's chat.",
        inputSchema: {
          outcomeId,
          limit: z.number().int().min(1).max(100).optional(),
          before: z.string().optional().describe("Only posts created before this ISO timestamp, for paging."),
        },
      }, async ({ outcomeId: id, limit, before }) => readOutcome("read_feed", id, async outcome => ({
        posts: await outcomeStore(store).listOutcomePosts(outcome.id, limit ?? 20, before),
      })))

      const metricKind = OutcomeMetricSchema.shape.kind.removeDefault()
        .describe("count adds up finished work per day, such as questions answered. level is a reading, such as failing tests or downloads.")
      // What a bot is for is its owner's call, so only a turn they started can set it.
      if (!background && !shared && !turn?.taskOrigin && (await BotPolicy.load(store, caller))?.isOwnerActing(principal)) {
        registerTool("set_outcome", {
          title: "Set the bot's outcome",
          description: "Set or change what this bot is for and the one number, tracked over time, that shows it doing that job. A bot has one outcome. Keep the metric id when only the wording changes, so its history stays.",
          inputSchema: {
            statement: z.string().describe("The outcome in a few plain words, e.g. Support questions answered per day, or Failing tests on main, down to 0."),
            timezone: z.string().optional().describe("The owner's IANA timezone, which decides when a day's count starts over. Defaults to UTC."),
            metric: z.object({
              id: z.string().describe("Stable metric id, e.g. questions_answered."),
              name: z.string().describe("What the number counts, in lowercase words that read well after it, e.g. questions answered."),
              kind: metricKind,
              howComputed: z.string().describe("Exactly what counts or where the reading comes from, precise enough to reproduce."),
              unit: z.string().optional().describe("Unit, e.g. % or ms. Leave out for plain counts."),
              target: z.number().nullable().optional().describe("Only when the owner gave one."),
            }),
          },
        }, async (input) => {
          const parsed = SetOutcomeInput.safeParse(input)
          if (!parsed.success) {
            const issue = parsed.error.issues[0]
            return invalidOutcomeInput(issue?.message ?? "Check the outcome.", issue?.path.join("."))
          }
          return outcomeTool(async () => {
            const outcome = await service.set(caller.userId, caller.botId!, parsed.data)
            return { ok: true, outcomeId: outcome.id }
          })
        })
      }

      // Anyone allowed to use the bot can give it work, so any of its sessions
      // can count finished work. Reading or changing the outcome stays the owner's.
      if (caller.botId) {
        registerTool("count_metric", {
          title: "Count finished work",
          description: "Add one finished piece of work to today's count for this bot's outcome. Call it once per piece of work, after it is done. Repeating a key is safe and never counts twice.",
          inputSchema: {
            key: z.string().describe("A stable name for this piece of work, such as the pull request URL or the Slack thread, so it is only counted once."),
            id: z.string().optional().describe("Metric id. Defaults to the outcome's main number."),
            amount: z.number().int().optional().describe("How much to add. Defaults to 1."),
          },
        }, async (input) => {
          const parsed = CountMetricInput.safeParse(input)
          if (!parsed.success) {
            const issue = parsed.error.issues[0]
            return invalidOutcomeInput(issue?.message ?? "Check the count.", issue?.path.join("."))
          }
          return outcomeTool(async () => {
            const bot = await botStore(store).getBot(caller.botId!)
            // Access can end while a turn runs, so check it now, in Slack by the same rules that let the message in.
            const allowed = !!bot?.enabled && (source?.kind === "slack" ? await slackAccess?.(caller, source) === true
              : await canUseBot(store, bot, caller.userId, caller.teamId))
            const outcome = !allowed ? null : bot.ownerId === caller.userId ? await writable() : await service.forBot(bot.ownerId, bot.id)
            return outcome ? service.count(outcome, parsed.data) : null
          }, { missing: "This bot has no outcome to count toward." })
        })
      }

      registerTool("define_metric", {
        title: "Define outcome metric",
        description: "Create or update a metric for your outcome, such as a supporting number beside the main one. Explain how it's computed so a person can audit it. Mark the one number that shows the bot doing its job as primary.",
        inputSchema: {
          id: z.string().describe("Stable metric id, e.g. pypi_28d_growth."),
          name: z.string().describe("Human-readable name."),
          howComputed: z.string().describe("Source and formula, precise enough to reproduce."),
          unit: z.string().optional().describe("Unit, e.g. %, downloads, ms."),
          kind: metricKind.optional(),
          target: z.number().nullable().optional().describe("Target value, if any."),
          isPrimary: z.boolean().optional(),
        },
      }, async (input) => {
        const outcome = await writable()
        return outcome ? outcomeTool(async () => { await service.defineMetric(outcome, input); return { ok: true } }) : noOutcome()
      })

      registerTool("record_metric", {
        title: "Record metric values",
        description: "Record dated values for a metric you defined with define_metric. One call per metric: pass its id and a points array, even for a single value. A value for an existing date replaces it.",
        inputSchema: {
          id: z.string().describe("Metric id from define_metric or outcome_state, not its name."),
          points: z.array(OutcomePointSchema.extend({
            date: OutcomePointSchema.shape.date.describe("Period as YYYY-MM-DD, or a UTC timestamp such as 2026-12-23T20:00:00Z. Numeric offsets like +00:00 are rejected."),
            value: OutcomePointSchema.shape.value.describe("A JSON number, not a string."),
          })).min(1).max(OUTCOME_LIMITS.pointsPerMetric),
        },
      }, async (input) => {
        const outcome = await writable()
        return outcome ? outcomeTool(() => service.recordMetric(outcome, input)) : noOutcome()
      })
    }

    return serveMcp(server, request, reply, () => {})
  })
}
