import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { serveMcp } from "@moyai/shared/mcp-http"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { alwaysLoadTools, BotSchema, GitRepoName, LocalHandoffInput, OpenSessionPullRequest } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { GitHubAccessError, GitHubAppPermissionDenial, type GitHubAccess } from "../github.js"
import { reportGitHubPermissionDenial, withGitHubPermissionDenials } from "../github-permission-denials.js"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import { applyEdit } from "../runtime/bot-access.js"
import { internalMcpGrant } from "../runtime/delegation-access.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import { withSpan } from "../telemetry.js"
import { actAsGitHubApp, githubToolErrorResult, githubToolFailure, registerGitHubTools } from "./github-tools.js"

const prErrorClasses = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "DatabaseError", "DrizzleQueryError"])
const prErrorCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "57P01", "53300"])
const prWriteDenialReasons = new Set(["repo_write_denied", "app_not_installed", "app_missing_contents_write", "user_lacks_push"])
const prPathGuidance = "the workspace-relative checkout directory containing .git, e.g. repositories/owner/name"
const prCommitCommand = '`git -C <path> rev-parse HEAD`'
const prCommitGuidance = `run ${prCommitCommand} after committing`
const prCommitFormat = "full 40- or 64-character lowercase hex SHA"
const openPullRequestInputSchema = {
  path: z.string({
    required_error: `Missing checkout path (use ${prPathGuidance})`,
    invalid_type_error: `Expected a string (use ${prPathGuidance})`,
  }).min(1, `Expected a nonempty path (use ${prPathGuidance})`).describe(`Use ${prPathGuidance}.`),
  repository: GitRepoName.describe("Repository from .moyai/repositories.json: GitHub owner/name, or GitLab host/group/project"),
  branch: z.string().min(1).describe("The branch checked out at path (must not be the default branch). To publish several branches, switch the checkout and call once per branch, not in parallel."),
  commit: z.string({
    errorMap: (issue, ctx) => {
      if (issue.code === "invalid_type") {
        const reason = ctx.data === undefined ? "Missing commit SHA" : "Expected a string"
        return { message: `${reason} (${prCommitGuidance})` }
      }
      if (issue.code === "invalid_string") {
        const reason = ctx.data === "" ? "Empty commit SHA, expected" : "Expected"
        return { message: `${reason} a ${prCommitFormat} (${prCommitGuidance})` }
      }
      return { message: ctx.defaultError }
    },
  }).regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).describe(`The ${prCommitFormat} of HEAD. After committing, run ${prCommitCommand}.`),
  title: z.string().trim().min(1).max(256).describe("Pull request title"),
  body: z.string().max(65_536).describe("Concise, high-signal pull request description in Markdown: what changed, why, concrete verification proof (before/after, command output, or publicly reachable preview/image links), and any unverified gaps."),
  baseBranch: z.string().trim().min(1).optional().describe("Base branch to merge into (defaults to the repository default branch)"),
  draft: z.boolean().optional().describe("When true, open the pull request as a draft."),
  asOriginalRequester: z.boolean().optional().describe("Request a fresh turn from the original requester when this operation must use their GitHub account."),
  handoffId: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Pending action ID provided by Moyai in a fresh requester turn."),
  updateDescription: z.boolean().optional().describe("When true, also update the existing open PR's title and body. Omit on retries that push commits only — do not set unless the agent was explicitly asked to update the PR description."),
}
const OpenPullRequestToolInput = z.object(openPullRequestInputSchema)
const prInputFields = new Set(Object.keys(openPullRequestInputSchema))
const knownDelegationTools = new Set(["open_pull_request", "update_bot_instructions", "delegate_task"])

function invalidPullRequestArgumentsHint(error: z.ZodError) {
  const details = [...new Set(error.issues.flatMap(issue => {
    const field = issue.path[0]
    return typeof field === "string" && prInputFields.has(field) ? [`${field}: ${issue.message}`] : []
  }))]
  if (details.length) return `Invalid pull request arguments:\n${details.join("\n")}`
  return "Check the pull request arguments."
}

function delegationToolCall(body: unknown): { id?: string | number; name: string; arguments: unknown } | undefined {
  if (!body || typeof body !== "object") return
  const payload = body as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } }
  if (payload.method !== "tools/call" || typeof payload.params?.name !== "string") return
  const id = typeof payload.id === "string" || typeof payload.id === "number" ? payload.id : undefined
  return { id, name: payload.params.name, arguments: payload.params.arguments }
}

function recordDelegationRejection(reason: string, toolName?: string) {
  const span = trace.getActiveSpan()
  if (!span) return
  span.setAttribute("moyai.delegation.failure_reason", reason)
  if (toolName && knownDelegationTools.has(toolName)) span.setAttribute("moyai.delegation.tool", toolName)
  if (toolName === "open_pull_request") span.setAttributes({
    "moyai.pull_request.stage": "authorize",
    "moyai.pull_request.failure_reason": reason,
    "moyai.pull_request.error_class": "DelegationRejection",
  })
}

function pushRequestErrorCode(error: unknown) {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && prErrorCodes.has(error.code)) {
    return error.code
  }
}

// Attached files outlive the sandbox and a parent session can read them, so this is how unpushed work gets back.
const attachPatch = "write your unpushed commits to a patch (git format-patch --stdout <base>..HEAD > work.patch) and attach_file it before you finish, so a parent session or the user can apply it instead of redoing the work."

export function registerDelegation(app: FastifyInstance, config: AppConfig, store: Store, sessions: SessionOrchestrator, github?: GitHubAccess) {
  // Held check waits end when this replica starts draining, before the drain cuts their connections.
  const draining = new AbortController()
  app.addHook("preClose", async () => draining.abort())
  app.post<{ Params: { runId: string } }>("/api/internal/delegation/:runId", async (request, reply) => {
    const { runId } = request.params
    const toolCall = delegationToolCall(request.body)
    const grant = internalMcpGrant(config, "delegation", runId, request.headers.authorization)
    if (!grant) {
      recordDelegationRejection("invalid_grant", toolCall?.name)
      return reply.code(401).send()
    }
    const live = await activeCredentialGrant(store, grant)
    if (!live) {
      recordDelegationRejection("inactive_grant", toolCall?.name)
      return reply.code(403).send()
    }
    const { run, session: parent } = live
    if (!parent || !run.initiatorUserId) {
      recordDelegationRejection("missing_principal", toolCall?.name)
      return reply.code(403).send()
    }

    if (usesDirectory(config) && !await isActiveDirectoryUser(store, run.initiatorUserId)) {
      recordDelegationRejection("inactive_directory_user", toolCall?.name)
      return reply.code(403).send()
    }

    if (!grant.localHandoffOnly && toolCall?.name === "open_pull_request") {
      const checked = OpenPullRequestToolInput.safeParse(toolCall.arguments)
      if (!checked.success) {
        const fields = [...new Set(checked.error.issues.map(issue => String(issue.path[0] ?? "")).filter(field => prInputFields.has(field)))].sort()
        await withSpan("moyai.open_pull_request", {
          "moyai.pull_request.stage": "validate",
          "moyai.pull_request.failure_reason": "invalid_arguments",
          "moyai.pull_request.error_class": "ValidationError",
          "moyai.pull_request.status_code": 400,
          ...(fields.length ? { "moyai.pull_request.invalid_fields": fields.join(",") } : {}),
        }, async span => {
          span.setStatus({ code: SpanStatusCode.ERROR, message: "Invalid arguments" })
        })
        // The MCP SDK would reject these arguments with a bare protocol error before the tool
        // handler runs; answer with the classified tool error instead so telemetry can read it.
        if (toolCall.id !== undefined) {
          const result = githubToolErrorResult("open_pull_request", "invalid_arguments", undefined,
            invalidPullRequestArgumentsHint(checked.error))
          return reply.code(200).header("content-type", "application/json")
            .send({ jsonrpc: "2.0", id: toolCall.id, result })
        }
      }
    }

    const server = alwaysLoadTools(new McpServer({ name: "moyai", version: "1.0.0" }))

    if (grant.repositories !== undefined && !grant.handoffOnly) {
      server.registerTool("export_local_handoff", {
        description: "Save a private, session-scoped patch for committed local-only changes when explicitly requested by the session owner. Exports one base-to-HEAD binary-capable patch per turn; does not push or create a pull request. The download remains available to the owner after pause. Include the returned link, exact base, branch and full HEAD SHA in your final response. read_attached_file does not return this export, so to hand commits to a parent session, attach_file a git format-patch file instead.",
        inputSchema: LocalHandoffInput.shape,
      }, async input => {
        try {
          const url = await sessions.exportLocalHandoff(run, input)
          return { content: [{ type: "text", text: `Saved local handoff for ${input.repository}\nBase: ${input.base}\nBranch: ${input.branch}\nHEAD: ${input.commit}\n[Download patch](${url})\nApply from the exact base with git apply --index.` }] }
        } catch (error) {
          const message = error instanceof GitHubAccessError ? error.message : "Could not save the local handoff. Try again."
          return { isError: true, content: [{ type: "text", text: message }] }
        }
      })
    }

    if (grant.localHandoffOnly) return serveMcp(server, request, reply)

    // Available to all active coding sessions with GitHub access configured.
    server.registerTool("open_pull_request", {
      description: grant.handoffOnly
        ? "This turn is handoff-only for GitHub pull requests. To request approval from the original requester, pass asOriginalRequester: true and an explicit baseBranch."
        : Array.isArray(grant.repositories) && grant.repositories.length === 0
          ? "No GitHub repositories are granted on this turn, so open_pull_request calls will be rejected. If you cannot push your commits, " + attachPatch
          : "Open a ready-for-review pull request for a committed branch in this session's workspace. Use this instead of gh pr create or curl. The server uses the linked GitHub account or repository App grant without returning credentials to the session. If it keeps failing, " + attachPatch,
      inputSchema: {
        ...openPullRequestInputSchema,
        baseBranch: openPullRequestInputSchema.baseBranch.describe(grant.handoffOnly
          ? "Exact base branch to merge into. Required on handoff-only turns."
          : "Base branch to merge into (defaults to the repository default branch). Required when asOriginalRequester is true."),
        asOriginalRequester: grant.handoffOnly
          ? openPullRequestInputSchema.asOriginalRequester.describe("Required (true) on this handoff-only turn to request approval from the original requester.")
          : openPullRequestInputSchema.asOriginalRequester,
      },
    }, async (input) => withGitHubPermissionDenials(store, run.id, "open_pull_request", () =>
      withSpan("moyai.open_pull_request", { "moyai.pull_request.stage": "validate" }, async span => {
      try {
        const parsed = OpenSessionPullRequest.safeParse(input)
        if (!parsed.success) {
          const fields = [...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? "")).filter(field => prInputFields.has(field)))].sort()
          span.setAttributes({
            "moyai.pull_request.failure_reason": "invalid_arguments",
            "moyai.pull_request.error_class": "ValidationError",
            "moyai.pull_request.status_code": 400,
            ...(fields.length ? { "moyai.pull_request.invalid_fields": fields.join(",") } : {}),
          })
          span.setStatus({ code: SpanStatusCode.ERROR, message: "Invalid arguments" })
          return githubToolErrorResult("open_pull_request", "invalid_arguments", undefined,
            invalidPullRequestArgumentsHint(parsed.error))
        }
        // Only grants issued before repository scoping omitted this field.
        const scope = grant.handoffOnly ? "handoff-only" : grant.repositories ?? "legacy"
        const result = await sessions.openPullRequestFromRun(run, parsed.data, scope)
        if ("code" in result) {
          span.setAttribute("moyai.pull_request.failure_reason", result.code)
          span.setAttribute("moyai.pull_request.error_class", "CredentialHandoffRequired")
          span.setStatus({ code: SpanStatusCode.ERROR, message: result.code })
          return { ...githubToolErrorResult("open_pull_request", result.code),
            structuredContent: { code: result.code, actionId: result.actionId } }
        }
        return { content: [{ type: "text", text: result.url }] }
      } catch (error) {
        if (error instanceof GitHubAppPermissionDenial) {
          return { content: [{ type: "text", text: JSON.stringify(reportGitHubPermissionDenial(error.denial, error.message)) }] }
        }
        if (error instanceof GitHubAccessError) {
          span.setAttributes({
            "moyai.pull_request.failure_reason": error.reason ?? `http_${error.statusCode}`,
            "moyai.pull_request.error_class": "GitHubAccessError",
            "moyai.pull_request.status_code": error.statusCode,
          })
          if (error.reason && prWriteDenialReasons.has(error.reason)) {
            span.setAttribute("moyai.pull_request.repository", input.repository)
          }
          if (error.upstream) {
            span.setAttribute("moyai.pull_request.upstream_error_class", error.upstream.errorClass)
            if (error.upstream.statusCode !== undefined) span.setAttribute("moyai.pull_request.upstream_status_code", error.upstream.statusCode)
          }
          span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${error.statusCode}` })
          return githubToolFailure("open_pull_request", error)
        }
        const className = error instanceof Error ? error.constructor?.name : "NonError"
        const name = error instanceof Error && !prErrorClasses.has(className) ? "Error" : className
        const code = pushRequestErrorCode(error) ?? (error instanceof Error ? pushRequestErrorCode(error.cause) : undefined)
        const message = `Unexpected pull request error (${name})`
        span.setAttribute("moyai.pull_request.failure_reason", code ? `unexpected_error:${code}` : "unexpected_error")
        span.setAttribute("moyai.pull_request.error_class", name)
        span.setStatus({ code: SpanStatusCode.ERROR, message })
        span.recordException({ name, message: code ? `${message}: ${code}` : message })
        return githubToolFailure("open_pull_request", error)
      }
    })))

    if (github && grant.repositories?.length) {
      await registerGitHubTools(server, grant.githubApp ? actAsGitHubApp(github, run.initiatorUserId, run.id) : github,
        run.initiatorUserId, grant.repositories, { store, id: run.id }, draining.signal)
    }

    // Available only to bot chats with sub-task delegation configured.
    if (run.initiatorUserId === parent.userId && parent.isBotChat && parent.botId && !run.operationKey.startsWith(taskFollowupPrefix)) {
      const bot = await store.getBot(parent.botId)
      // Only the bot's owner may change what the bot remembers, and only on turns
      // the owner authored: wake turns carry untrusted event text.
      if (bot?.enabled && bot.ownerId === parent.userId && !run.operationKey.startsWith(wakePrefix)) {
        server.registerTool("update_bot_instructions", {
          description: "Save this bot's standing instructions when its owner describes the bot's job, behavior, or preferences in this chat. Replaces the instructions used by every future chat, task, and automation, so send the complete instructions: merge what is already saved with the new guidance.",
          inputSchema: {
            instructions: z.string().trim().min(1).describe("The bot's complete standing instructions."),
            description: z.string().trim().min(1).max(200).optional().describe("One short line on what the bot does, shown next to its name. Send it when the job is new or has changed."),
            replaces: z.string().describe("The exact saved instructions being replaced: the bot instructions this chat started with, or the instructions this tool last saved. Empty for a bot without instructions."),
          },
        }, async ({ instructions, description, replaces }) => {
          try {
            // Compare-and-swap on the saved text: a concurrent save from Edit bot
            // or bot setup must not be silently overwritten by an older merge.
            const result = await store.withTaskLock(bot.id, null, async tx => {
              const existing = await tx.getBot(bot.id)
              if (!existing?.enabled || existing.ownerId !== parent.userId) return null
              const saved = existing.systemPrompt.trim()
              if (saved !== replaces.trim()) return { conflict: saved }
              const updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString()
              return tx.upsertBot(BotSchema.parse(applyEdit(existing, { systemPrompt: instructions, ...(description && { description }) }, true, updatedAt)))
            })
            if (!result) return { isError: true, content: [{ type: "text", text: "This bot is unavailable." }] }
            if ("conflict" in result) {
              return { isError: true, content: [{ type: "text", text:
                "The saved instructions changed while you were chatting. Merge your update into the current instructions below and retry with them as replaces:\n\n" + result.conflict,
              }] }
            }
            return { content: [{ type: "text", text: "Saved. Every future chat and task will use these instructions." }] }
          } catch {
            return { isError: true, content: [{ type: "text", text: "Could not save the instructions. Try again." }] }
          }
        })
      }
      if (bot?.enabled && bot.ownerId === parent.userId && bot.maxChildSessions) {
        server.registerTool("delegate_task", {
          description: "Delegate independent work or verification that advances the current task. Give self-contained instructions within the task's scope. The result will appear here and trigger a follow-up turn.",
          inputSchema: { prompt: z.string().trim().min(1).max(32000) },
        }, async ({ prompt }, extra) => {
          try {
            const task = await sessions.startTask({
              userId: parent.userId, teamId: parent.teamId, bot, parentSessionId: parent.id, parentRunId: runId,
              operationKey: String(extra.requestId), prompt,
            })
            if (task) return { content: [{ type: "text", text: `Started background task ${task.session.id}` }] }
            return { isError: true, content: [{ type: "text", text: "This bot has reached its background task limit." }] }
          } catch {
            return { isError: true, content: [{ type: "text", text: "Unable to start task. Check the bot chat before retrying." }] }
          }
        })
      }
    }

    return serveMcp(server, request, reply)
  })
}
