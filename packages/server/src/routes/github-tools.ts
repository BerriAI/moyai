import timers from "node:timers/promises"
import { aborted } from "node:util"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { trace } from "@opentelemetry/api"
import { GitHubRepoName, isGitHubToolErrorReason, toolErrorContent, type GitHubToolAction } from "@moyai/shared"
import { z } from "zod"
import { GitHubAccessError, GitHubApiError, GitHubAppPermissionDenial, GitHubToolGuidanceError, githubAppPermissionError, formatAcceptedPermissions, githubHttpFailureStatus, githubRejectedFields, githubUpstreamErrors, isGitHubAppPermissionResponse, type GitHubAccess } from "../github.js"
import type { Store } from "../db/store.js"
import { reportGitHubPermissionDenial, withGitHubPermissionDenials } from "../github-permission-denials.js"

const MAX_POLL_TIMEOUT_SECONDS = 240
const MAX_POLL_REQUEST_TIMEOUT_MS = 30_000
const MERGE_STATE_TIMEOUT_MS = 3_000

const PR_TEMPLATE_PATHS = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
]

export function repoPath(repository: string): string {
  const [owner, name] = repository.split("/")
  return `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`
}

function splitRepo(repository: string): { owner: string; name: string } {
  const [owner, name] = repository.split("/")
  return { owner: owner!, name: name! }
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] }
}

function githubActionFailure(status: number, action: GitHubToolAction) {
  switch (status) {
    case 400: return "invalid_arguments"
    case 401:
    case 403: return "access_denied"
    case 404: return "not_found"
    case 405: return action === "merge_pr" ? "not_mergeable" : "conflict"
    case 409: return "conflict"
    case 422: return "validation_failed"
    case 429: return "rate_limited"
    default: return status >= 500 ? "unavailable" : status >= 400 ? "request_rejected" : "failed"
  }
}

const pushDenialHint = "GitHub did not confirm push access to this repository for your linked account. Ask a repository maintainer to check your write access or open the pull request from your patch. Do not retry until access changes."
const recoveryHints = new Map([
  ["invalid_arguments", "GitHub rejected the request arguments. Check the tool inputs."],
  ["access_denied", "GitHub denied access. Check your repository permissions and the GitHub App installation."],
  ["not_found", "GitHub could not find the target. Check the repository, number, or ref."],
  ["conflict", "The target changed on GitHub since it was read. Refresh its state and retry."],
  ["not_mergeable", "The pull request cannot be merged. Resolve conflicts or failing merge requirements first."],
  ["validation_failed", "GitHub rejected the request as invalid. Check the arguments against the GitHub API requirements."],
  ["rate_limited", "GitHub rate limit reached. Wait before retrying."],
  ["unavailable", "GitHub returned a server error. Try again shortly."],
  ["request_rejected", "GitHub rejected the request. Try again shortly."],
  ["failed", "GitHub did not complete the request. Try again shortly."],
  ["github_timeout", "GitHub timed out. Try again shortly."],
  ["invalid_github_response", "GitHub returned an unexpected response. Try again shortly."],
  ["api_transport_error", "GitHub could not be reached. Try again shortly."],
  ["log_download_transport_error", "GitHub job log download failed. Try again shortly."],
  ["log_download_failed", "GitHub job log download failed. Try again shortly."],
  ["invalid_log_download_url", "GitHub returned an invalid job log download URL. Try again shortly."],
  ["repo_outside_grant", "This repository is outside the run's GitHub grant."],
  ["repo_write_denied", pushDenialHint],
  ["user_lacks_push", pushDenialHint],
  ["app_not_installed", "Ask a GitHub organization owner to add the repository to the Moyai GitHub App installation."],
  ["app_missing_contents_write", "Ask a GitHub organization owner to approve Contents: write for the Moyai GitHub App."],
  ["github_not_connected", "Connect your GitHub account or ask an administrator to configure the GitHub App."],
  ["github_auth_expired", "Reconnect your GitHub account in Settings."],
  ["github_transport_error", "GitHub could not be reached. Try again shortly."],
  ["handoff_only_turn", "This turn can only request a handoff to the original requester."],
  ["handoff_missing_base_branch", "Specify the exact base branch before requesting a handoff."],
  ["credential_handoff_required", "The original requester must start a fresh turn before this operation can continue."],
  ["default_branch_head", "Create a feature branch and commit your changes before opening a pull request."],
  ["non_fast_forward", "Update your branch before opening a pull request."],
  ["checkout_changed", "Refresh the checkout's Git status and try again."],
  ["sandbox_mismatch", "The request reached a stale session workspace sandbox. Try again shortly, or start a fresh turn if it persists."],
  ["stale_writer", "The session workspace changed. Refresh the Git status and try again."],
  ["push_in_progress", "Another branch push is already in progress. Wait for it to finish and try again."],
  ["run_inactive", "This run is no longer active. Start a fresh turn and try again."],
  ["desktop_in_use", "The branch cannot be pushed while a person controls the desktop or a handoff is waiting on them. It stays blocked until no one has control and no handoff is waiting, so repeating the call before then will not help. If your own request_handoff call is still running, wait for its result. Otherwise tell the user the pull request is waiting on that, and open it once the desktop is free."],
  ["rebase_dirty_worktree", "The remote branch has newer commits and the checkout has uncommitted changes. Commit or stash your changes, rebase onto the remote branch, and try again."],
  ["rebase_conflict", "The remote branch has newer commits and automatic rebase hit conflicts. Fetch the remote branch, rebase onto it, resolve the conflicts, and try again."],
  ["rebase_failed", "The remote branch has newer commits and automatic rebase failed. Fetch the remote branch, rebase onto it, and try again."],
  ["request_body_limit", "Fetch the latest base branch if your checkout is stale. If your commits contain large files, remove them from the commits being pushed or share a patch instead."],
  ["missing_objects", "Objects the push needs are missing from the checkout, for example files a partial clone never downloaded. In the checkout, list them with `git rev-list --objects --missing=print HEAD --not --remotes`, fetch each id on a line that starts with ? using `git fetch origin <id>...`, then try again. Repeating the call without them fails the same way."],
  ["app_permission_missing", "GitHub denied access. Check your repository write access and the GitHub App permissions."],
  ["repo_outside_org", "This repository is outside the configured GitHub organization."],
  ["repo_archived", "This repository is archived, so GitHub rejects writes to it."],
  ["github_repository_mismatch", "GitHub could not find this repository. Check your access and that the GitHub App is installed on it."],
  ["installation_not_authorized", "GitHub could not find this repository. Check your access and that the GitHub App is installed on it."],
  ["base_branch_not_found", "The base branch does not exist in this repository. Check the baseBranch argument."],
  ["github_installation_token_failed", "GitHub repository credentials could not be issued. Ask your organization administrator to check the app installation."],
  ["github_oauth_failed", "GitHub authorization failed. Reconnect your GitHub account in Settings."],
  ["automation_initiator", "A linked user must start a new turn to open a pull request."],
  ["turn_inactive", "This turn is no longer active. Start a fresh turn and try again."],
  ["workspace_inactive", "The session workspace is not active. Try again shortly."],
  ["workspace_changed", "The session workspace changed. Commit on the current branch and try again."],
  ["workspace_changed_before_push", "The session workspace changed. Refresh the Git status and try again."],
  ["runner_unreachable", "Could not reach the session workspace. Try again shortly."],
  ["runner_unauthorized", "The session workspace rejected the request. Try again shortly."],
  ["invalid_rebase_response", "The session workspace returned an invalid rebase response. Try again."],
  ["original_requester_unverified", "The original requester could not be verified."],
  ["handoff_invalid", "This handoff is invalid, expired, or already used."],
  ["unexpected_error", "Try again."],
])

export function githubToolFailure(action: GitHubToolAction, error: unknown) {
  const access = error instanceof GitHubAccessError ? error : undefined
  const upstream = access?.upstream?.statusCode
  const status = upstream !== undefined && Number.isInteger(upstream) && upstream >= 100 && upstream <= 599 ? upstream : undefined
  const reason = access?.reason && isGitHubToolErrorReason(access.reason) ? access.reason
    : access ? githubActionFailure(error instanceof GitHubApiError ? error.failureStatus : status ?? access.statusCode, action)
    : error instanceof DOMException && error.name === "TimeoutError" ? "github_timeout"
    : error instanceof z.ZodError ? "invalid_github_response"
    : "unexpected_error"
  // Only GitHubToolGuidanceError messages are agent-safe by construction. Other error
  // messages can embed upstream GitHub response text (GitHubApiError) or runner git
  // output (push failures), so those fall back to the static per-reason guidance.
  let hint = error instanceof GitHubToolGuidanceError ? error.message || recoveryHints.get(reason) : recoveryHints.get(reason)
  // GitHub's structured validation errors name the rejected fields with
  // identifier-like codes; pass them on so the caller can fix the arguments
  // instead of retrying the same call.
  if (error instanceof GitHubApiError && error.rejectedFields && (reason === "invalid_arguments" || reason === "validation_failed")) {
    hint = `${hint ?? ""} Rejected: ${error.rejectedFields}.`.trimStart()
  }
  return githubToolErrorResult(action, reason, status, hint)
}

// GitHub refuses to enable auto-merge for a few ordinary reasons and reports them only as
// free text on a 200 response. Its text is not agent-safe, so each known refusal maps to
// fixed guidance; anything else keeps the generic hint.
const autoMergeRefusals: Array<[RegExp, string]> = [
  [/\bin (?:clean|unstable) status\b/i, "GitHub has no pending merge requirement to wait for on this pull request, so auto-merge cannot be enabled. Check its state with view_pr, then call merge_pr without autoMerge to merge it now."],
  [/\bauto.?merge is not allowed\b/i, "Auto-merge is turned off for this repository. Ask a repository admin to allow it. If the base branch does not use a merge queue, merge_pr without autoMerge also works once the pull request is mergeable."],
  [/\bprotected branch rules not configured\b/i, "The base branch has no required checks or reviews, so GitHub has nothing to wait for. Call merge_pr without autoMerge once the pull request is mergeable."],
]

function autoMergeRefusal(error: unknown) {
  return knownRefusal(autoMergeRefusals, error)
}

// GitHub refuses a review for a few ordinary reasons and names them only as free text in the
// 422 body. Without the reason the caller repeats the same review, so each known refusal
// maps to fixed guidance; anything else keeps the generic hint.
const reviewRefusals: Array<[RegExp, string]> = [
  [/\bapprove your own pull request\b/i, "GitHub does not let an account approve its own pull request, and this review is submitted as the pull request's author. Retrying will not change that. Use event COMMENT with a body, or have a different account approve."],
  [/\brequest changes on your own pull request\b/i, "GitHub does not let an account request changes on its own pull request, and this review is submitted as the pull request's author. Retrying will not change that. Use event COMMENT with a body instead."],
  [/\bmust be part of the diff\b|\b(?:path|line|position) could not be resolved\b/i, "An inline comment points at a path or line that is not in this pull request's diff. Read the changed lines with pr_events kind files, then fix or drop that comment and submit again."],
]

function knownRefusal(refusals: Array<[RegExp, string]>, error: unknown) {
  if (!(error instanceof GitHubApiError) || error.failureStatus !== 422) return
  const texts = [error.message, ...(error.upstreamErrors ?? [])]
  const hint = refusals.find(([pattern]) => texts.some(text => pattern.test(text)))?.[1]
  return hint && new GitHubToolGuidanceError(hint, 422, "validation_failed", error.upstream)
}

const mergeBlockerHints = {
  draft: "Mark the pull request ready for review before merging.",
  conflicts: "Resolve the merge conflicts before trying again.",
  behind_base: "Update the pull request branch with the latest changes from the base branch.",
  required_checks: "Wait for required checks to pass, or fix the failing checks before merging.",
  required_reviews: "Get the required approvals before merging.",
  merge_queue: "Add the pull request to the merge queue instead of merging directly.",
  branch_policy: "Check the base branch rules on GitHub and satisfy them before merging.",
}

type MergeBlocker = keyof typeof mergeBlockerHints

const directMergeRefusals: Array<[RegExp, MergeBlocker]> = [
  [/\brequired (?:status )?checks?\b|\bstatus checks? (?:is|are|must be) required\b/i, "required_checks"],
  [/\bdraft pull request\b|\bpull request is (?:still )?a draft\b|\b(?:merge|merged) (?:a )?draft\b/i, "draft"],
  [/\b(?:merge conflicts?|cannot be merged without conflicts|conflicts? (?:must be resolved|with the base branch))\b/i, "conflicts"],
  [/\b(?:not up[ -]to[ -]date|out[ -]of[ -]date|behind (?:the )?base branch)\b/i, "behind_base"],
  [/\brequired (?:approving )?reviews?\b|\bapproving reviews? (?:is|are) required\b|\breview(?:s| approval)? (?:is|are) required\b/i, "required_reviews"],
  [/\bmerge queue\b/i, "merge_queue"],
  [/\b(?:base branch policy|protected branch|branch protection|repository rule(?:s|set)?)\b/i, "branch_policy"],
]

type MergeState = {
  state?: string
  isDraft?: boolean
  mergeable?: string
  mergeStateStatus?: string
  reviewDecision?: string
  isInMergeQueue?: boolean
  isMergeQueueEnabled?: boolean
  statusCheckRollup?: { contexts?: {
    nodes?: Array<{ isRequired?: boolean; status?: string; conclusion?: string; state?: string } | null>
    pageInfo?: { hasPreviousPage?: boolean }
  } }
}

const pendingCheckRuns = new Set(["REQUESTED", "QUEUED", "IN_PROGRESS", "WAITING", "PENDING"])
const failedCheckRuns = new Set(["ACTION_REQUIRED", "TIMED_OUT", "CANCELLED", "FAILURE", "STARTUP_FAILURE", "STALE"])
const blockingCommitStatuses = new Set(["EXPECTED", "ERROR", "FAILURE", "PENDING"])

function mergeStateBlocker(pr: MergeState | null | undefined): { blocker: MergeBlocker; hint?: string } | undefined {
  if (pr?.state !== "OPEN") return
  if (pr.isDraft === true || pr.mergeStateStatus === "DRAFT") return { blocker: "draft" }
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") return { blocker: "conflicts" }
  if (pr.mergeStateStatus === "BEHIND") return { blocker: "behind_base" }
  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    return { blocker: "required_reviews", hint: "Address the requested changes and get the required approvals before merging." }
  }
  if (pr.reviewDecision === "REVIEW_REQUIRED") return { blocker: "required_reviews" }
  const contexts = pr.statusCheckRollup?.contexts
  if (contexts?.nodes?.some(check => check?.isRequired === true &&
    (blockingCommitStatuses.has(check.state ?? "") || pendingCheckRuns.has(check.status ?? "") ||
      (check.status === "COMPLETED" && failedCheckRuns.has(check.conclusion ?? ""))))) return { blocker: "required_checks" }
  if (pr.isInMergeQueue === true) return { blocker: "merge_queue", hint: "Wait for the merge queue instead of merging directly." }
  if (pr.isMergeQueueEnabled === true && contexts?.pageInfo?.hasPreviousPage !== true) return { blocker: "merge_queue" }
}

async function readMergeState(github: GitHubAccess, userId: string, repository: string, prNumber: number, signal: AbortSignal) {
  const { owner, name } = splitRepo(repository)
  const response = await github.apiRequest(userId, "/graphql", {
    repository, method: "POST", signal,
    body: JSON.stringify({
      query: `query($owner:String!, $name:String!, $number:Int!) {
        repository(owner:$owner, name:$name) {
          pullRequest(number:$number) {
            state isDraft mergeable mergeStateStatus reviewDecision isMergeQueueEnabled isInMergeQueue
            statusCheckRollup {
              contexts(last:100) {
                pageInfo { hasPreviousPage }
                nodes {
                  ... on CheckRun { isRequired(pullRequestNumber:$number) status conclusion }
                  ... on StatusContext { isRequired(pullRequestNumber:$number) state }
                }
              }
            }
          }
        }
      }`,
      variables: { owner, name, number: prNumber },
    }),
  })
  const payload = await readApiJson<{ errors?: unknown[]; data?: { repository?: { pullRequest?: MergeState | null } } }>(response)
  if (payload?.errors?.length) return
  return payload?.data?.repository?.pullRequest
}

async function directMergeRefusal(error: unknown, github: GitHubAccess, userId: string, repository: string, prNumber: number) {
  if (!(error instanceof GitHubApiError) || error.upstream?.statusCode !== 405) return
  const texts = [error.message.replace(/^GitHub API error \(405\): /, ""), ...(error.upstreamErrors ?? [])]
  const explicit = directMergeRefusals.find(([pattern]) => texts.some(text => pattern.test(text)))?.[1]
  let diagnosis: ReturnType<typeof mergeStateBlocker> = explicit ? { blocker: explicit } : undefined
  if (!diagnosis) {
    if (texts.some(text => !/^\s*(?:pull request is not mergeable\.?|HTTP 405)?\s*$/i.test(text))) return
    const signal = AbortSignal.timeout(MERGE_STATE_TIMEOUT_MS)
    const lookup = readMergeState(github, userId, repository, prNumber, signal)
    try {
      diagnosis = mergeStateBlocker(await Promise.race([lookup, aborted(signal, lookup).then(() => undefined)]))
    } catch {
      return
    }
  }
  if (!diagnosis) return
  const { blocker, hint = mergeBlockerHints[blocker] } = diagnosis
  trace.getActiveSpan()?.setAttribute("moyai.github.merge_blocker", blocker)
  return new GitHubToolGuidanceError(`Merge blocker: ${blocker}. ${hint}`, 405, "not_mergeable", error.upstream)
}

export function githubToolErrorResult(action: GitHubToolAction, reason: string, status?: number, hint = recoveryHints.get(reason)) {
  const operation = status === undefined ? "GitHub operation failed" : `GitHub HTTP ${status}`
  const errorClass = `github.${action}_${status === undefined ? "" : `http_${status}_`}${reason}`
  return { isError: true, content: [toolErrorContent(errorClass, `${operation}: ${reason}.${hint ? ` ${hint}` : ""}`)] }
}

// GitHub words its 403s differently for a missing App permission, a user without access and
// a policy block. The wording travels with the error, so only the denial that fails the tool
// reaches the span, as one matching pair and with anything shaped like a credential removed.
const upstreamDenials = new WeakMap<object, { detail: string; accepted: string | null }>()

function recordUpstreamDenial(error: unknown) {
  const denial = error instanceof Error ? upstreamDenials.get(error) : undefined
  const span = denial && trace.getActiveSpan()
  if (!span) return
  span.setAttribute("moyai.github.upstream_403_detail", denial.detail
    .replace(/\b(?:gh[pousr]_|github_pat_)\w+|\bBearer\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 200))
  const permission = formatAcceptedPermissions(denial.accepted)
  if (permission) span.setAttribute("moyai.github.permission", permission)
}

export async function readApiJson<T = unknown>(response: Response, requiredPermission?: string): Promise<T> {
  const text = response.ok ? await response.text() : await response.text().catch(() => "")
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const detail = parsed && typeof parsed === "object" && "message" in parsed && typeof (parsed as { message?: unknown }).message === "string"
      ? (parsed as { message: string }).message
      : text.slice(0, 300) || `HTTP ${response.status}`
    const failureStatus = githubHttpFailureStatus(response, detail)
    const accepted = response.headers.get("x-accepted-github-permissions")
    const error = isGitHubAppPermissionResponse(response, detail)
      ? githubAppPermissionError(formatAcceptedPermissions(accepted) ?? requiredPermission, { errorClass: "http", statusCode: 403 })
      : new GitHubApiError(`GitHub API error (${response.status}): ${detail}`,
        response.status >= 400 && response.status < 500 ? response.status : 502, failureStatus, response.status)
    if (error instanceof GitHubApiError) {
      error.rejectedFields = githubRejectedFields(parsed)
      error.upstreamErrors = githubUpstreamErrors(parsed)
    }
    if (response.status === 403) upstreamDenials.set(error, { detail, accepted })
    throw error
  }
  return parsed as T
}

const checkPermissions = ["Checks: read", "Commit statuses: read"] as const

async function fetchChecksSnapshot(github: GitHubAccess, userId: string, repository: string, ref: string, signal?: AbortSignal) {
  const base = repoPath(repository)
  const [runsRes, statusRes] = await Promise.all([
    github.apiRequest(userId, `${base}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`, {
      repository, signal, permission: checkPermissions[0],
    }),
    github.apiRequest(userId, `${base}/commits/${encodeURIComponent(ref)}/status`, {
      repository, signal, permission: checkPermissions[1],
    }),
  ])
  const [runs, status] = await Promise.all([
    readApiJson<{ check_runs: Array<Record<string, unknown>> }>(runsRes, "Checks: read"),
    readApiJson<{ state: string; statuses: Array<Record<string, unknown>> }>(statusRes, "Commit statuses: read"),
  ])
  if (!Array.isArray(runs?.check_runs) || !Array.isArray(status?.statuses) || !status.state) {
    throw new GitHubAccessError("GitHub returned incomplete check runs or commit statuses.")
  }
  const checkRuns = runs.check_runs.map(r => ({
    id: r.id,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    htmlUrl: r.html_url,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  }))
  const commitStatuses = status.statuses.map(s => ({
    context: s.context,
    state: s.state,
    description: s.description,
    targetUrl: s.target_url,
  }))
  const pending = checkRuns.some(c => c.status !== "completed") || commitStatuses.some(s => s.state === "pending")
  const failed = checkRuns.some(c => ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(String(c.conclusion ?? "")))
    || commitStatuses.some(s => s.state === "failure" || s.state === "error")
  return { ref, combinedStatus: status.state, pending, failed, checkRuns, commitStatuses }
}

function checksDeadline(timeoutSeconds: number) {
  return Date.now() + Math.min(Math.max(timeoutSeconds, 1), MAX_POLL_TIMEOUT_SECONDS) * 1_000
}

async function pollChecks(
  github: GitHubAccess,
  userId: string,
  repository: string,
  ref: string,
  wait: "none" | "all" | "failure",
  deadline: number,
  pollIntervalSeconds: number,
  draining?: AbortSignal,
) {
  const intervalMs = Math.min(Math.max(pollIntervalSeconds, 2), 60) * 1_000
  let lastSnap: Awaited<ReturnType<typeof fetchChecksSnapshot>> | undefined
  // A draining replica cuts held requests when its drain window ends, which fails the whole call.
  // Answer with the last snapshot first, so the caller's next wait lands on a live replica.
  const interrupted = (snapshot: NonNullable<typeof lastSnap>) => {
    trace.getActiveSpan()?.setAttribute("moyai.github.checks_wait_ended", "server_draining")
    return { ...snapshot, timedOut: true }
  }
  const pause = (ms: number) => timers.setTimeout(ms, undefined, { signal: draining }).catch(() => {})
  for (;;) {
    const remainingAtPollStart = deadline - Date.now()
    const signal = lastSnap
      ? AbortSignal.timeout(Math.min(MAX_POLL_REQUEST_TIMEOUT_MS, Math.max(1, remainingAtPollStart)))
      : undefined
    try {
      const snapshot = fetchChecksSnapshot(github, userId, repository, ref, signal)
      const next = await (signal ? Promise.race([
        snapshot,
        aborted(signal, snapshot).then(() => { throw signal.reason }),
        ...(draining ? [aborted(draining, snapshot).then(() => undefined)] : []),
      ]) : snapshot)
      if (!next) {
        snapshot.catch(() => {})
        return interrupted(lastSnap!)
      }
      lastSnap = next
    } catch (error) {
      if (lastSnap && draining?.aborted) return interrupted(lastSnap)
      const pollAborted = signal?.aborted
      const deadlineReached = (pollAborted && remainingAtPollStart <= MAX_POLL_REQUEST_TIMEOUT_MS) || Date.now() >= deadline
      if (lastSnap && deadlineReached && (pollAborted ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")))) {
        return { ...lastSnap, timedOut: true }
      }
      throw error
    }
    if (wait === "none" || (wait === "failure" && lastSnap.failed) || !lastSnap.pending) return lastSnap
    if (draining?.aborted) return interrupted(lastSnap)
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ...lastSnap, timedOut: true }
    if (remaining <= intervalMs) {
      for (let left = remaining; left > 0; left = deadline - Date.now()) {
        await pause(left)
        if (draining?.aborted) return interrupted(lastSnap)
      }
      return { ...lastSnap, timedOut: true }
    }
    await pause(intervalMs)
    if (draining?.aborted) return interrupted(lastSnap)
    if (Date.now() >= deadline) return { ...lastSnap, timedOut: true }
  }
}

type ReviewThreadPage = {
  nodes: Array<{ id: string }>
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

async function reviewThreadPage(
  github: GitHubAccess, userId: string, repository: string, prNumber: number, after?: string, includeComments = true,
) {
  const data = await github.graphql<{
    repository?: { pullRequest?: { reviewThreads?: ReviewThreadPage } }
  }>(userId, `query($owner:String!,$name:String!,$number:Int!,$after:String,$includeComments:Boolean!){
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        reviewThreads(first:50,after:$after){
          pageInfo{ hasNextPage endCursor }
          nodes{
            id isResolved isOutdated path line
            comments(first:10) @include(if:$includeComments){
              pageInfo{ hasNextPage }
              nodes{ id databaseId body author{login} createdAt }
            }
          }
        }
      }
    }
  }`, { ...splitRepo(repository), number: prNumber, after, includeComments }, repository, undefined, "Pull requests: read")
  const page = data.repository?.pullRequest?.reviewThreads
  if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean" ||
      (page.pageInfo.hasNextPage && !page.pageInfo.endCursor)) {
    throw new GitHubAccessError("GitHub returned an incomplete review thread page.")
  }
  return page
}

// The mutation only takes a global node ID. Verify it under the granted PR before writing anything.
async function requireReviewThread(
  github: GitHubAccess, userId: string, repository: string, prNumber: number, threadId: string,
) {
  const seen = new Set<string>()
  let after: string | undefined
  for (;;) {
    const page = await reviewThreadPage(github, userId, repository, prNumber, after, false)
    if (page.nodes.some(thread => thread.id === threadId)) return
    const { hasNextPage, endCursor } = page.pageInfo
    if (!hasNextPage || !endCursor || seen.has(endCursor)) break
    seen.add(endCursor)
    after = endCursor
  }
  throw new GitHubAccessError("Review thread does not belong to this pull request.", 403)
}

/**
 * GitHub access that acts as the Moyai GitHub App for a bot owner. Reads use the
 * App's installation token. Writes also require the owner's own write access to
 * the repository, so the App never does more than the owner could.
 */
// Owner write checks, shared across the separate tool calls of one run. Each
// entry expires so a changed GitHub permission takes effect within minutes.
const OWNER_WRITE_TTL_MS = 5 * 60_000
const ownerWriteChecks = new Map<string, { expires: number; allowed: Promise<boolean | undefined> }>()

export function actAsGitHubApp(github: GitHubAccess, ownerId: string, runId: string): GitHubAccess {
  const canWrite = (repository: string) => {
    const now = Date.now()
    for (const [key, entry] of ownerWriteChecks) if (entry.expires <= now) ownerWriteChecks.delete(key)
    const key = JSON.stringify([runId, ownerId, repository.toLowerCase()])
    const cached = ownerWriteChecks.get(key)
    if (cached) return cached.allowed
    // Cache a definite answer only. A failed lookup denies every caller waiting
    // on it, then drops out of the cache so the next call retries.
    const entry = { expires: now + OWNER_WRITE_TTL_MS, allowed: Promise.resolve<boolean | undefined>(false) }
    entry.allowed = github.linkedUserPermissions(ownerId, repository)
      .then(permissions => permissions?.push === true || permissions?.maintain === true || permissions?.admin === true, () => {
        if (ownerWriteChecks.get(key) === entry) ownerWriteChecks.delete(key)
        return undefined
      })
    ownerWriteChecks.set(key, entry)
    return entry.allowed
  }
  const apiRequest: GitHubAccess["apiRequest"] = async (_userId, path, options) => {
    const method = (options.method ?? "GET").toUpperCase()
    const write = path === "/graphql" ? !!options.graphqlMutation : method !== "GET" && method !== "HEAD"
    const allowed = write ? await canWrite(options.repository) : true
    // A failed lookup is not a denial: the next call checks again, so the agent may retry.
    if (allowed === undefined) {
      throw new GitHubToolGuidanceError("The bot owner's write access to this repository could not be checked. Try again shortly.", 503)
    }
    if (!allowed) {
      throw new GitHubToolGuidanceError("The bot owner needs write access to this repository for the bot to change it as the Moyai GitHub App. Ask a repository maintainer to grant the owner write access. Do not retry until access changes.", 403, "repo_write_denied")
    }
    return github.apiRequest(undefined, path, options)
  }
  return new Proxy(github, {
    get(target, property, receiver) {
      if (property === "apiRequest") return apiRequest
      if (property === "appPermission") {
        return (repository: string, key: string, options?: { cached?: boolean }) => github.appPermission(repository, key, { cached: options?.cached })
      }
      if (property === "assertGitHubPermissions") {
        return (_userId: string, repository: string, permissions: readonly string[]) => github.assertGitHubPermissions(undefined, repository, permissions)
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

// GraphQL reports a missing App permission as an error on a 200 response, without naming it.
async function discussionGraphql<T>(permission: string, request: Promise<T>): Promise<T> {
  try {
    return await request
  } catch (error) {
    if (error instanceof GitHubApiError && /^resource not accessible by integration\.?$/i.test(error.message.trim())) {
      throw githubAppPermissionError(permission, error.upstream)
    }
    throw error
  }
}

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type DiscussionReply = {
  id: string; databaseId: number | null; url: string; body: string; createdAt: string; author: { login: string } | null
}
type DiscussionComment = DiscussionReply & { isAnswer: boolean; replies: Page<DiscussionReply> }
type Discussion = {
  id: string; number: number; title: string; body: string; url: string; closed: boolean; locked: boolean
  author: { login: string } | null; category: { name: string }; comments: Page<DiscussionComment>
}

const discussionReplyFields = "id databaseId url body createdAt author{login}"
const discussionReplies = `pageInfo{ hasNextPage endCursor } nodes{ ${discussionReplyFields} }`

function readDiscussions<T>(github: GitHubAccess, userId: string, repository: string, query: string, variables: Record<string, unknown>) {
  return discussionGraphql("Discussions: read",
    github.graphql<T>(userId, query, variables, repository, undefined, "Discussions: read"))
}

function foundDiscussion<T>(data: { repository?: { discussion?: T | null } }): T {
  const discussion = data.repository?.discussion
  if (!discussion) {
    throw new GitHubToolGuidanceError("GitHub could not find this discussion. Check the repository and discussion number.", 404, "not_found")
  }
  return discussion
}

/** One page of a discussion's comments, each with up to its first 100 replies. */
async function readDiscussion(github: GitHubAccess, userId: string, repository: string, discussionNumber: number, after?: string) {
  return foundDiscussion(await readDiscussions<{ repository?: { discussion?: Discussion | null } }>(github, userId, repository,
    `query($owner:String!,$name:String!,$number:Int!,$after:String){
      repository(owner:$owner,name:$name){
        discussion(number:$number){
          id number title body url closed locked author{login} category{name}
          comments(first:50,after:$after){
            pageInfo{ hasNextPage endCursor }
            nodes{ ${discussionReplyFields} isAnswer replies(first:100){ ${discussionReplies} } }
          }
        }
      }
    }`, { ...splitRepo(repository), number: discussionNumber, after }))
}

/** The pages of replies after the ones that came with the comment. */
async function* laterReplies(github: GitHubAccess, userId: string, repository: string, comment: DiscussionComment) {
  let { hasNextPage, endCursor } = comment.replies.pageInfo
  while (hasNextPage && endCursor) {
    const data = await readDiscussions<{ node?: { replies?: Page<DiscussionReply> } | null }>(github, userId, repository,
      `query($id:ID!,$after:String){ node(id:$id){ ... on DiscussionComment { replies(first:100,after:$after){ ${discussionReplies} } } } }`,
      { id: comment.id, after: endCursor })
    const replies = data.node?.replies
    if (!replies) throw new GitHubAccessError("GitHub returned an incomplete discussion reply page.")
    yield replies.nodes
    if (replies.pageInfo.endCursor === endCursor) return
    ;({ hasNextPage, endCursor } = replies.pageInfo)
  }
}

// The mutation only takes global node IDs, so find both under the granted repository before writing.
// GitHub nests replies one level deep, so answering a reply posts to the comment above it.
async function discussionTarget(
  github: GitHubAccess, userId: string, repository: string, discussionNumber: number, replyTo?: number,
): Promise<{ discussionId: string; replyToId?: string }> {
  if (replyTo === undefined) {
    const { id } = foundDiscussion(await readDiscussions<{ repository?: { discussion?: { id: string } | null } }>(github, userId, repository,
      `query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ discussion(number:$number){ id } } }`,
      { ...splitRepo(repository), number: discussionNumber }))
    return { discussionId: id }
  }
  const matches = (entry: DiscussionReply) => entry.databaseId === replyTo
  const longThreads: DiscussionComment[] = []
  let discussionId: string
  let after: string | undefined
  for (;;) {
    const { id, comments } = await readDiscussion(github, userId, repository, discussionNumber, after)
    discussionId = id
    const parent = comments.nodes.find(comment => matches(comment) || comment.replies.nodes.some(matches))
    if (parent) return { discussionId, replyToId: parent.id }
    longThreads.push(...comments.nodes.filter(comment => comment.replies.pageInfo.hasNextPage))
    const { hasNextPage, endCursor } = comments.pageInfo
    if (!hasNextPage || !endCursor || endCursor === after) break
    after = endCursor
  }
  for (const comment of longThreads) {
    for await (const replies of laterReplies(github, userId, repository, comment)) {
      if (replies.some(matches)) return { discussionId, replyToId: comment.id }
    }
  }
  throw new GitHubToolGuidanceError("This discussion has no comment with that ID. Read the comment IDs with view_discussion.", 404, "not_found")
}

const actionsWriteUnavailable = "Rerunning and dispatching workflows is not available for this repository: " +
  "the Moyai GitHub App has no Actions: write permission there. Do not retry. List the runs instead, " +
  "or tell the user which run to rerun in GitHub."

// GitHub answers a linked account that may not write to the repository with the same refusal as an App
// without the permission, so this text names neither. The class and span detail stay as GitHub gave them.
const actionsWriteRefused = "GitHub refused to rerun or dispatch this workflow for the account making the call. " +
  "Do not retry. List the runs instead, or tell the user which run to rerun in GitHub."

async function readActionsWriteError(response: Response): Promise<never> {
  try {
    return await readApiJson<never>(response, "Actions: write")
  } catch (error) {
    if (error instanceof GitHubToolGuidanceError && error.reason === "app_permission_missing") error.message = actionsWriteRefused
    throw error
  }
}

// Rerun and dispatch need Actions: write. They are offered unless this server already knows the App lacks
// it for every repository. Only the last installation record seen is read here, so listing tools never
// waits on GitHub; the call itself checks again. An unknown level counts as possible.
async function mayWriteActions(github: GitHubAccess, userId: string, repositories: string[]) {
  const owners = new Map(repositories.map(repo => [repo.split("/")[0]!.toLowerCase(), repo]))
  const levels = await Promise.all([...owners.values()].map(repo =>
    github.appPermission(repo, "actions", { userId, cached: true }).catch(() => undefined)))
  return levels.some(level => level === undefined || level === "write")
}

export async function registerGitHubTools(
  server: McpServer, github: GitHubAccess, userId: string, repositories: string[],
  run: { store: Store; id: string }, draining?: AbortSignal,
): Promise<void> {
  const allowed = new Set(repositories.map(repo => repo.toLowerCase()))
  const actionsWrite = await mayWriteActions(github, userId, repositories)
  const register = <T extends z.ZodRawShape>(action: Exclude<GitHubToolAction, "open_pull_request">,
    config: { description: string; inputSchema: T }, fn: (input: z.output<z.ZodObject<T>>) => Promise<unknown>) =>
    server.registerTool<never, z.ZodRawShape>(`github_${action}`, config, async input => {
      const subAction = action === "workflow_runs" && typeof input.action === "string" ? `${action}.${input.action}` : action
      return withGitHubPermissionDenials(run.store, run.id, subAction, async () => {
        try {
          if ("repository" in input && (typeof input.repository !== "string" || !allowed.has(input.repository.toLowerCase()))) {
            throw new GitHubAccessError("This repository is outside the run's GitHub grant.", 403, "repo_outside_grant")
          }
          return ok(await fn(input as z.output<z.ZodObject<T>>))
        } catch (error) {
          if (error instanceof GitHubAppPermissionDenial) {
            // Actions: write is not a permission anyone is asked to grant, so the result says what to do without it.
            return ok(reportGitHubPermissionDenial(error.denial,
              error.denial.permission === "Actions: write" ? actionsWriteUnavailable : error.message))
          }
          recordUpstreamDenial(error)
          return githubToolFailure(action, error)
        }
      })
    })

  // --- Repositories & Metadata ---

  register("list_repos", {
    description: "List GitHub repositories accessible in this workspace, optionally filtered by a substring query.",
    inputSchema: {
      query: z.string().optional().describe("Optional case-insensitive filter matched against repository fullName or description"),
      limit: z.number().int().min(1).max(200).optional().describe("Max repositories to return (default 50)"),
    },
  }, async ({ query, limit }) => {
    const catalog = await github.repositoryCatalog(userId)
    const needle = query?.trim().toLowerCase()
    const filtered = catalog.repositories.filter(r => allowed.has(r.fullName.toLowerCase()) &&
      (!needle || r.fullName.toLowerCase().includes(needle) || r.description.toLowerCase().includes(needle)))
    return {
      organization: catalog.organization,
      total: filtered.length,
      repositories: filtered.slice(0, limit ?? 50),
    }
  })

  register("repo_info", {
    description: "Get repository metadata (default branch, visibility, archive status, topics, open issues, permissions).",
    inputSchema: { repository: GitHubRepoName },
  }, async ({ repository }) => {
    const res = await github.apiRequest(userId, repoPath(repository), { repository })
    const data = await readApiJson<Record<string, unknown>>(res)
    return {
      fullName: data.full_name,
      description: data.description,
      defaultBranch: data.default_branch,
      private: data.private,
      archived: data.archived,
      fork: data.fork,
      htmlUrl: data.html_url,
      openIssuesCount: data.open_issues_count,
      topics: data.topics,
      allowSquashMerge: data.allow_squash_merge,
      allowMergeCommit: data.allow_merge_commit,
      allowRebaseMerge: data.allow_rebase_merge,
      allowAutoMerge: data.allow_auto_merge,
      permissions: data.permissions,
    }
  })

  register("branch_protection", {
    description: "Read branch protection rules for a branch (defaults to the repository default branch).",
    inputSchema: {
      repository: GitHubRepoName,
      branch: z.string().trim().min(1).optional(),
    },
  }, async ({ repository, branch }) => {
    let target = branch
    if (!target) {
      const repoRes = await github.apiRequest(userId, repoPath(repository), { repository })
      const repo = await readApiJson<{ default_branch: string }>(repoRes)
      target = repo.default_branch
    }
    const res = await github.apiRequest(userId, `${repoPath(repository)}/branches/${encodeURIComponent(target)}/protection`, {
      repository, preservePermission403: true,
    })
    if (res.status === 404) return { repository, branch: target, protected: false }
    if (res.status === 403) return { repository, branch: target, protected: "unknown", note: "Branch protection requires Administration: read permission on the GitHub App or user admin access." }
    return { repository, branch: target, protected: true, rules: await readApiJson(res) }
  })

  register("fetch_pr_template", {
    description: "Fetch the repository's pull request template (if one exists).",
    inputSchema: {
      repository: GitHubRepoName,
      ref: z.string().trim().min(1).optional().describe("Branch or commit SHA to read the template from"),
    },
  }, async ({ repository, ref }) => {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
    for (const templatePath of PR_TEMPLATE_PATHS) {
      const res = await github.apiRequest(userId, `${repoPath(repository)}/contents/${templatePath}${query}`, {
        repository, preservePermission403: true,
      })
      if (!res.ok) continue
      const data = await res.json() as { content?: string; encoding?: string; path?: string }
      if (data.content && data.encoding === "base64") {
        return { found: true, path: data.path ?? templatePath, content: Buffer.from(data.content, "base64").toString("utf8") }
      }
    }
    return { found: false, content: "" }
  })

  // --- Pull Request Lifecycle ---

  register("list_prs", {
    description: "List pull requests in a repository with optional state, head, base, author, and query filters.",
    inputSchema: {
      repository: GitHubRepoName,
      state: z.enum(["open", "closed", "all"]).optional().default("open"),
      head: z.string().optional().describe("Filter by head branch (owner:branch or branch)"),
      base: z.string().optional().describe("Filter by base branch"),
      author: z.string().optional().describe("Filter by author GitHub login"),
      query: z.string().optional().describe("Case-insensitive substring filter on title"),
      perPage: z.number().int().min(1).max(100).optional().default(30),
      page: z.number().int().min(1).optional().default(1),
    },
  }, async ({ repository, state, head, base, author, query, perPage, page }) => {
    const { owner } = splitRepo(repository)
    const params = new URLSearchParams({ state, per_page: String(perPage), page: String(page) })
    if (head) params.set("head", head.includes(":") ? head : `${owner}:${head}`)
    if (base) params.set("base", base)
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls?${params}`, { repository })
    const items = await readApiJson<Array<Record<string, unknown>>>(res)
    const filtered = items.filter(pr => {
      const login = (pr.user as { login?: string } | null)?.login?.toLowerCase()
      if (author && login !== author.toLowerCase()) return false
      if (query && !String(pr.title ?? "").toLowerCase().includes(query.toLowerCase())) return false
      return true
    })
    return filtered.map(pr => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      author: (pr.user as { login?: string } | null)?.login,
      authorAssociation: pr.author_association,
      head: (pr.head as { ref?: string } | null)?.ref,
      base: (pr.base as { ref?: string } | null)?.ref,
      labels: ((pr.labels as Array<{ name: string }>) ?? []).map(l => l.name),
      htmlUrl: pr.html_url,
      updatedAt: pr.updated_at,
    }))
  })

  register("view_pr", {
    description: "Inspect a pull request, including CI checks and up to 50 review threads with GraphQL IDs. Failed optional lookups return null and are listed in unavailable. When reviewThreadsPageInfo.hasNextPage is true, pass its endCursor as threadsAfter for the next page.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive().describe("Pull request number (positive integer)"),
      includeChecks: z.boolean().optional().default(true),
      includeThreads: z.boolean().optional().default(true),
      threadsAfter: z.string().min(1).optional(),
    },
  }, async ({ repository, prNumber, includeChecks, includeThreads, threadsAfter }) => {
    const base = repoPath(repository)
    const prRes = await github.apiRequest(userId, `${base}/pulls/${prNumber}`, { repository })
    const pr = await readApiJson<Record<string, unknown>>(prRes)
    const headSha = (pr.head as { sha?: string })?.sha ?? ""
    const unavailable: string[] = []
    const optional = async <T>(field: string, read: () => Promise<T>) => {
      try {
        return await read()
      } catch {
        unavailable.push(field)
        return null
      }
    }
    const [comments, reviews, checks, threadPage] = await Promise.all([
      optional("comments", async () => {
        const res = await github.apiRequest(userId, `${base}/issues/${prNumber}/comments?per_page=50`, { repository, permission: "Issues: read" })
        const items = await readApiJson<Array<Record<string, unknown>>>(res)
        return items.map(c => ({ id: c.id, author: (c.user as { login?: string } | null)?.login, body: c.body, createdAt: c.created_at }))
      }),
      optional("reviews", async () => {
        const res = await github.apiRequest(userId, `${base}/pulls/${prNumber}/reviews?per_page=50`, { repository })
        const items = await readApiJson<Array<Record<string, unknown>>>(res)
        return items.map(r => ({ id: r.id, author: (r.user as { login?: string } | null)?.login, state: r.state, body: r.body, submittedAt: r.submitted_at }))
      }),
      includeChecks ? optional("checks", async () => {
        if (!headSha) throw new GitHubAccessError("GitHub returned no head commit.")
        await github.assertGitHubPermissions(userId, repository, checkPermissions)
        return fetchChecksSnapshot(github, userId, repository, headSha)
      }) : null,
      includeThreads ? optional("reviewThreads", () => reviewThreadPage(github, userId, repository, prNumber, threadsAfter)) : null,
    ])
    return {
      number: pr.number,
      nodeId: pr.node_id,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      draft: pr.draft,
      merged: pr.merged,
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      author: (pr.user as { login?: string } | null)?.login,
      authorAssociation: pr.author_association,
      head: { ref: (pr.head as { ref?: string })?.ref, sha: headSha },
      base: { ref: (pr.base as { ref?: string })?.ref, sha: (pr.base as { sha?: string })?.sha },
      labels: ((pr.labels as Array<{ name: string }>) ?? []).map(l => l.name),
      assignees: ((pr.assignees as Array<{ login: string }>) ?? []).map(a => a.login),
      requestedReviewers: ((pr.requested_reviewers as Array<{ login: string }>) ?? []).map(r => r.login),
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      htmlUrl: pr.html_url,
      comments,
      reviews,
      reviewThreads: threadPage?.nodes ?? null,
      reviewThreadsPageInfo: threadPage?.pageInfo ?? null,
      checks,
      unavailable: unavailable.sort(),
    }
  })

  register("pr_events", {
    description: "Fetch paginated PR comments, inline review comments, reviews, or commits.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      kind: z.enum(["issue_comments", "review_comments", "reviews", "commits", "files"]),
      perPage: z.number().int().min(1).max(100).optional().default(30),
      page: z.number().int().min(1).optional().default(1),
    },
  }, async ({ repository, prNumber, kind, perPage, page }) => {
    const base = repoPath(repository)
    const suffix = kind === "issue_comments" ? `issues/${prNumber}/comments`
      : kind === "review_comments" ? `pulls/${prNumber}/comments`
      : kind === "reviews" ? `pulls/${prNumber}/reviews`
      : kind === "commits" ? `pulls/${prNumber}/commits`
      : `pulls/${prNumber}/files`
    const res = await github.apiRequest(userId, `${base}/${suffix}?per_page=${perPage}&page=${page}`, {
      repository, permission: kind === "issue_comments" ? "Issues: read" : "Pull requests: read",
    })
    return readApiJson(res)
  })

  register("update_pr", {
    description: "Update a pull request's title, body, and/or base branch.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      title: z.string().trim().min(1).max(256).optional(),
      body: z.string().max(65_536).optional(),
      base: z.string().trim().min(1).optional().describe("New base branch name"),
    },
  }, async ({ repository, prNumber, title, body, base }) => {
    const payload: Record<string, unknown> = {}
    if (title !== undefined) payload.title = title
    if (body !== undefined) payload.body = body
    if (base !== undefined) payload.base = base
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify(payload),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, title: pr.title, base: (pr.base as { ref?: string })?.ref, state: pr.state, htmlUrl: pr.html_url }
  })

  register("mark_pr_ready", {
    description: "Mark a draft pull request as ready for review.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, async ({ repository, prNumber }) => {
    const prRes = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, { repository })
    const pr = await readApiJson<{ node_id: string }>(prRes)
    const data = await github.graphql<{ markPullRequestReadyForReview?: { pullRequest?: { number: number; isDraft: boolean; url: string } } }>(
      userId,
      `mutation($id:ID!){ markPullRequestReadyForReview(input:{pullRequestId:$id}){ pullRequest{ number isDraft url } } }`,
      { id: pr.node_id },
      repository,
      "pull_requests",
    )
    const updated = data.markPullRequestReadyForReview?.pullRequest
    if (updated?.number !== prNumber || updated.isDraft !== false) {
      throw new GitHubAccessError("GitHub did not confirm the pull request is ready for review.")
    }
    return updated
  })

  register("convert_pr_to_draft", {
    description: "Convert an open pull request to draft.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, async ({ repository, prNumber }) => {
    const prRes = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, { repository })
    const pr = await readApiJson<{ node_id: string }>(prRes)
    const data = await github.graphql<{ convertPullRequestToDraft?: { pullRequest?: { number: number; isDraft: boolean; url: string } } }>(
      userId,
      `mutation($id:ID!){ convertPullRequestToDraft(input:{pullRequestId:$id}){ pullRequest{ number isDraft url } } }`,
      { id: pr.node_id },
      repository,
      "pull_requests",
    )
    const updated = data.convertPullRequestToDraft?.pullRequest
    if (updated?.number !== prNumber || updated.isDraft !== true) {
      throw new GitHubAccessError("GitHub did not confirm the pull request is a draft.")
    }
    return updated
  })

  register("close_pr", {
    description: "Close an open pull request.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, async ({ repository, prNumber }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify({ state: "closed" }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, state: pr.state, htmlUrl: pr.html_url }
  })

  register("reopen_pr", {
    description: "Reopen a closed pull request.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, async ({ repository, prNumber }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify({ state: "open" }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, state: pr.state, htmlUrl: pr.html_url }
  })

  register("merge_pr", {
    description: "Merge a pull request (or enable auto-merge via GraphQL when autoMerge is true).",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      mergeMethod: z.enum(["merge", "squash", "rebase"]).optional().default("squash"),
      commitTitle: z.string().optional(),
      commitMessage: z.string().optional(),
      sha: z.string().optional().describe("Optional expected head SHA"),
      autoMerge: z.boolean().optional().default(false),
    },
  }, async ({ repository, prNumber, mergeMethod, commitTitle, commitMessage, sha, autoMerge }) => {
    if (autoMerge) {
      const prRes = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, { repository })
      const pr = await readApiJson<{ node_id: string }>(prRes)
      const data = await github.graphql<{ enablePullRequestAutoMerge?: { pullRequest?: Record<string, unknown> } }>(
        userId,
        `mutation($id:ID!,$method:PullRequestMergeMethod!){
          enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method}){
            pullRequest{ number url autoMergeRequest{ enabledAt mergeMethod } }
          }
        }`,
        { id: pr.node_id, method: mergeMethod.toUpperCase() },
        repository,
        "auto-merge",
      ).catch(error => { throw autoMergeRefusal(error) ?? error })
      const updated = data.enablePullRequestAutoMerge?.pullRequest
      if (updated?.number !== prNumber || !updated.autoMergeRequest) {
        throw new GitHubAccessError("GitHub did not confirm auto-merge was enabled.")
      }
      return updated
    }
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}/merge`, {
      repository,
      method: "PUT",
      body: JSON.stringify({
        merge_method: mergeMethod,
        ...(commitTitle ? { commit_title: commitTitle } : {}),
        ...(commitMessage ? { commit_message: commitMessage } : {}),
        ...(sha ? { sha } : {}),
      }),
    })
    return readApiJson(res)
      .catch(async error => { throw await directMergeRefusal(error, github, userId, repository, prNumber) ?? error })
  })

  // --- PR Triage, Comments & Reviews ---

  register("add_labels", {
    description: "Add labels to a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      labels: z.array(z.string().min(1)).min(1),
    },
  }, async ({ repository, number, labels }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/labels`, {
      repository, method: "POST", body: JSON.stringify({ labels }),
    })
    const result = await readApiJson<Array<{ name: string }>>(res, "Issues: write")
    return { number, labels: result.map(l => l.name) }
  })

  register("remove_labels", {
    description: "Remove one or more labels from a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      labels: z.array(z.string().min(1)).min(1),
    },
  }, async ({ repository, number, labels }) => {
    for (const label of labels) {
      const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/labels/${encodeURIComponent(label)}`, {
        repository, method: "DELETE",
      })
      if (res.status !== 404 && !res.ok) await readApiJson(res, "Issues: write")
    }
    return { number, removed: labels }
  })

  register("request_reviewers", {
    description: "Request individual users or teams to review a pull request.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      reviewers: z.array(z.string().min(1)).optional().default([]),
      teamReviewers: z.array(z.string().min(1)).optional().default([]),
    },
  }, async ({ repository, prNumber, reviewers, teamReviewers }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}/requested_reviewers`, {
      repository, method: "POST", body: JSON.stringify({ reviewers, team_reviewers: teamReviewers }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return {
      prNumber,
      requestedReviewers: ((pr.requested_reviewers as Array<{ login: string }>) ?? []).map(r => r.login),
      requestedTeams: ((pr.requested_teams as Array<{ slug: string }>) ?? []).map(t => t.slug),
    }
  })

  register("add_assignees", {
    description: "Add assignees to a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      assignees: z.array(z.string().min(1)).min(1),
    },
  }, async ({ repository, number, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/assignees`, {
      repository, method: "POST", body: JSON.stringify({ assignees }),
    })
    const data = await readApiJson<{ assignees?: Array<{ login: string }> }>(res, "Issues: write")
    return { number, assignees: (data.assignees ?? []).map(a => a.login) }
  })

  register("remove_assignees", {
    description: "Remove assignees from a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      assignees: z.array(z.string().min(1)).min(1),
    },
  }, async ({ repository, number, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/assignees`, {
      repository, method: "DELETE", body: JSON.stringify({ assignees }),
    })
    const data = await readApiJson<{ assignees?: Array<{ login: string }> }>(res, "Issues: write")
    return { number, assignees: (data.assignees ?? []).map(a => a.login) }
  })

  register("comment_on_pr", {
    description: "Post a general PR comment, reply to an inline review comment (inReplyTo), post a new inline diff comment (path + line), and/or resolve a review thread (resolveThreadId).",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      body: z.string().min(1).optional(),
      inReplyTo: z.number().int().positive().optional().describe("Inline review comment ID to reply to"),
      path: z.string().min(1).optional().describe("File path for a new inline diff comment"),
      line: z.number().int().positive().optional().describe("Line number in the diff for an inline comment"),
      startLine: z.number().int().positive().optional().describe("Optional start line for a multi-line inline comment"),
      side: z.enum(["LEFT", "RIGHT"]).optional().default("RIGHT"),
      commitId: z.string().optional().describe("Commit SHA for an inline comment (defaults to PR head SHA)"),
      resolveThreadId: z.string().min(1).optional().describe("GraphQL review thread node ID (PRRT_...) to resolve"),
    },
  }, async ({ repository, prNumber, body, inReplyTo, path, line, startLine, side, commitId, resolveThreadId }) => {
    const base = repoPath(repository)
    const out: Record<string, unknown> = {}
    if (resolveThreadId) await requireReviewThread(github, userId, repository, prNumber, resolveThreadId)
    if (body) {
      if (inReplyTo) {
        const res = await github.apiRequest(userId, `${base}/pulls/${prNumber}/comments/${inReplyTo}/replies`, {
          repository, method: "POST", body: JSON.stringify({ body }),
        })
        const c = await readApiJson<{ id: number; html_url: string }>(res)
        out.comment = { id: c.id, htmlUrl: c.html_url, kind: "review_reply" }
      } else if (path && line) {
        let sha = commitId
        if (!sha) {
          const prRes = await github.apiRequest(userId, `${base}/pulls/${prNumber}`, { repository })
          const pr = await readApiJson<{ head: { sha: string } }>(prRes)
          sha = pr.head.sha
        }
        const res = await github.apiRequest(userId, `${base}/pulls/${prNumber}/comments`, {
          repository,
          method: "POST",
          body: JSON.stringify({
            body,
            commit_id: sha,
            path,
            line,
            side,
            ...(startLine ? { start_line: startLine, start_side: side } : {}),
          }),
        })
        const c = await readApiJson<{ id: number; html_url: string }>(res)
        out.comment = { id: c.id, htmlUrl: c.html_url, kind: "review_comment" }
      } else {
        const res = await github.apiRequest(userId, `${base}/issues/${prNumber}/comments`, {
          repository, method: "POST", body: JSON.stringify({ body }), permission: "Pull requests: write",
        })
        const c = await readApiJson<{ id: number; html_url: string }>(res)
        out.comment = { id: c.id, htmlUrl: c.html_url, kind: "issue_comment" }
      }
    }
    if (resolveThreadId) {
      const data = await github.graphql<{ resolveReviewThread?: { thread?: { id: string; isResolved: boolean } } }>(
        userId,
        `mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ id isResolved } } }`,
        { id: resolveThreadId },
        repository,
        "pull_requests",
      )
      const thread = data.resolveReviewThread?.thread
      if (thread?.id !== resolveThreadId || thread.isResolved !== true) {
        throw new GitHubAccessError("GitHub did not confirm the thread was resolved.")
      }
      out.resolvedThread = thread
    }
    return out
  })

  register("edit_comment", {
    description: "Edit an existing issue/PR comment or inline PR review comment.",
    inputSchema: {
      repository: GitHubRepoName,
      commentId: z.number().int().positive(),
      body: z.string().min(1),
      kind: z.enum(["issue_comment", "review_comment"]).optional().default("issue_comment"),
    },
  }, async ({ repository, commentId, body, kind }) => {
    const segment = kind === "review_comment" ? "pulls/comments" : "issues/comments"
    const res = await github.apiRequest(userId, `${repoPath(repository)}/${segment}/${commentId}`, {
      repository, method: "PATCH", body: JSON.stringify({ body }),
    })
    const c = await readApiJson<{ id: number; html_url: string }>(res)
    return { id: c.id, htmlUrl: c.html_url }
  })

  register("delete_comment", {
    description: "Delete an existing issue/PR comment or inline PR review comment.",
    inputSchema: {
      repository: GitHubRepoName,
      commentId: z.number().int().positive(),
      kind: z.enum(["issue_comment", "review_comment"]).optional().default("issue_comment"),
    },
  }, async ({ repository, commentId, kind }) => {
    const segment = kind === "review_comment" ? "pulls/comments" : "issues/comments"
    const res = await github.apiRequest(userId, `${repoPath(repository)}/${segment}/${commentId}`, {
      repository, method: "DELETE",
    })
    if (!res.ok) await readApiJson(res)
    return { deleted: true, commentId, kind }
  })

  register("submit_pr_review", {
    description: "Submit a pull request review (COMMENT, APPROVE, or REQUEST_CHANGES) with optional grouped inline diff comments.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
      body: z.string().optional(),
      commitId: z.string().optional(),
      comments: z.array(z.object({
        path: z.string().min(1),
        line: z.number().int().positive(),
        startLine: z.number().int().positive().optional(),
        side: z.enum(["LEFT", "RIGHT"]).optional().default("RIGHT"),
        body: z.string().min(1),
      })).optional(),
    },
  }, async ({ repository, prNumber, event, body, commitId, comments }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}/reviews`, {
      repository,
      method: "POST",
      body: JSON.stringify({
        event,
        ...(body ? { body } : {}),
        ...(commitId ? { commit_id: commitId } : {}),
        ...(comments?.length ? {
          comments: comments.map(c => ({
            path: c.path,
            line: c.line,
            side: c.side,
            body: c.body,
            ...(c.startLine ? { start_line: c.startLine, start_side: c.side } : {}),
          })),
        } : {}),
      }),
    })
    const review = await readApiJson<{ id: number; state: string; html_url: string }>(res)
      .catch(error => { throw knownRefusal(reviewRefusals, error) ?? error })
    return { id: review.id, state: review.state, htmlUrl: review.html_url }
  })

  // --- CI, Checks & Actions ---

  register("pr_checks", {
    description: `Get CI check runs and commit statuses for a pull request, with optional server-side polling until completion or first failure (capped at ${MAX_POLL_TIMEOUT_SECONDS} seconds).`,
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      wait: z.enum(["none", "all", "failure"]).optional().default("none"),
      timeoutSeconds: z.number().int().min(1).max(600).optional().default(180),
      pollIntervalSeconds: z.number().int().min(2).max(60).optional().default(15),
    },
  }, async ({ repository, prNumber, wait, timeoutSeconds, pollIntervalSeconds }) => {
    const deadline = checksDeadline(timeoutSeconds)
    await github.assertGitHubPermissions(userId, repository, checkPermissions)
    const prRes = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, { repository })
    const pr = await readApiJson<{ head: { sha: string } }>(prRes, "Pull requests: read")
    return pollChecks(github, userId, repository, pr.head.sha, wait, deadline, pollIntervalSeconds, draining)
  })

  register("commit_checks", {
    description: `Get CI check runs and commit statuses for a commit SHA or branch ref, with optional server-side polling (capped at ${MAX_POLL_TIMEOUT_SECONDS} seconds).`,
    inputSchema: {
      repository: GitHubRepoName,
      ref: z.string().trim().min(1),
      wait: z.enum(["none", "all", "failure"]).optional().default("none"),
      timeoutSeconds: z.number().int().min(1).max(600).optional().default(180),
      pollIntervalSeconds: z.number().int().min(2).max(60).optional().default(15),
    },
  }, async ({ repository, ref, wait, timeoutSeconds, pollIntervalSeconds }) => {
    await github.assertGitHubPermissions(userId, repository, checkPermissions)
    return pollChecks(github, userId, repository, ref, wait, checksDeadline(timeoutSeconds), pollIntervalSeconds, draining)
  })

  register("ci_job_logs", {
    description: "Fetch plain-text logs for a GitHub Actions job by jobId.",
    inputSchema: {
      repository: GitHubRepoName,
      jobId: z.number().int().positive(),
      tailLines: z.number().int().min(1).max(2_000).optional().default(200),
    },
  }, async ({ repository, jobId, tailLines }) => {
    const logs = await github.fetchJobLogs(userId, repository, jobId)
    const text = typeof logs === "string" ? logs : await readApiJson<never>(logs, "Actions: read")
    const lines = text.split("\n")
    const sliced = lines.length > tailLines ? lines.slice(-tailLines) : lines
    return { jobId, totalLines: lines.length, returnedLines: sliced.length, logs: sliced.join("\n") }
  })

  const workflowRunsInput = {
    repository: GitHubRepoName,
    action: z.enum(["list", "rerun", "rerun_failed", "dispatch"]).optional().default("list"),
    branch: z.string().optional(),
    runId: z.number().int().positive().optional(),
    workflowId: z.union([z.string().min(1), z.number().int().positive()]).optional(),
    ref: z.string().optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    perPage: z.number().int().min(1).max(100).optional().default(20),
  }
  // Without Actions: write the schema offers list alone. A rerun or dispatch sent anyway is refused
  // as an invalid action before any GitHub request, not silently answered with a list.
  const listRunsInput = {
    repository: workflowRunsInput.repository, action: z.enum(["list"]).optional().default("list"),
    branch: workflowRunsInput.branch, perPage: workflowRunsInput.perPage,
  } as unknown as typeof workflowRunsInput
  register("workflow_runs", {
    description: actionsWrite
      ? "List GitHub Actions workflow runs, rerun a workflow run (or failed jobs), or dispatch a workflow."
      : "List GitHub Actions workflow runs. Rerunning and dispatching workflows is not available in this workspace.",
    inputSchema: actionsWrite ? workflowRunsInput : listRunsInput,
  }, async ({ repository, action, branch, runId, workflowId, ref, inputs, perPage }) => {
    const base = repoPath(repository)
    // Several organizations can share one session, and only some may hold the permission.
    const level = action === "list" ? undefined : await github.appPermission(repository, "actions", { userId }).catch(() => undefined)
    if (level && level !== "write") throw new GitHubToolGuidanceError(actionsWriteUnavailable, 403, "app_permission_missing")
    if (action === "list") {
      const params = new URLSearchParams({ per_page: String(perPage) })
      if (branch) params.set("branch", branch)
      const res = await github.apiRequest(userId, `${base}/actions/runs?${params}`, {
        repository, permission: "Actions: read",
      })
      const data = await readApiJson<{ workflow_runs?: Array<Record<string, unknown>> }>(res, "Actions: read")
      return (data.workflow_runs ?? []).map(r => ({
        id: r.id, name: r.name, status: r.status, conclusion: r.conclusion,
        headBranch: r.head_branch, headSha: r.head_sha, htmlUrl: r.html_url, createdAt: r.created_at,
      }))
    }
    if (action === "rerun" || action === "rerun_failed") {
      if (!runId) throw new GitHubToolGuidanceError("runId is required to rerun a workflow.", 400)
      const suffix = action === "rerun_failed" ? "rerun-failed-jobs" : "rerun"
      const res = await github.apiRequest(userId, `${base}/actions/runs/${runId}/${suffix}`, {
        repository, method: "POST",
      })
      if (!res.ok) await readActionsWriteError(res)
      return { ok: true, action, runId }
    }
    if (!workflowId || !ref) throw new GitHubToolGuidanceError("workflowId and ref are required to dispatch a workflow.", 400)
    const res = await github.apiRequest(userId, `${base}/actions/workflows/${encodeURIComponent(String(workflowId))}/dispatches`, {
      repository, method: "POST", body: JSON.stringify({ ref, inputs: inputs ?? {} }),
    })
    if (!res.ok) await readActionsWriteError(res)
    return { ok: true, action, workflowId, ref }
  })

  // --- Issues & Repository Labels ---

  register("list_issues", {
    description: "List issues in a repository (excludes pull requests).",
    inputSchema: {
      repository: GitHubRepoName,
      state: z.enum(["open", "closed", "all"]).optional().default("open"),
      labels: z.string().optional().describe("Comma-separated label names"),
      assignee: z.string().optional(),
      creator: z.string().optional(),
      perPage: z.number().int().min(1).max(100).optional().default(30),
      page: z.number().int().min(1).optional().default(1),
    },
  }, async ({ repository, state, labels, assignee, creator, perPage, page }) => {
    const params = new URLSearchParams({ state, per_page: String(perPage), page: String(page) })
    if (labels) params.set("labels", labels)
    if (assignee) params.set("assignee", assignee)
    if (creator) params.set("creator", creator)
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues?${params}`, { repository })
    const items = await readApiJson<Array<Record<string, unknown>>>(res)
    return items.filter(i => !("pull_request" in i)).map(i => ({
      number: i.number,
      title: i.title,
      state: i.state,
      author: (i.user as { login?: string } | null)?.login,
      labels: ((i.labels as Array<{ name: string }>) ?? []).map(l => l.name),
      assignees: ((i.assignees as Array<{ login: string }>) ?? []).map(a => a.login),
      htmlUrl: i.html_url,
      updatedAt: i.updated_at,
    }))
  })

  register("view_issue", {
    description: "View a GitHub issue and its comments.",
    inputSchema: { repository: GitHubRepoName, issueNumber: z.number().int().positive() },
  }, async ({ repository, issueNumber }) => {
    const base = repoPath(repository)
    const issueRes = await github.apiRequest(userId, `${base}/issues/${issueNumber}`, { repository })
    const i = await readApiJson<Record<string, unknown>>(issueRes)
    const commentsRes = await github.apiRequest(userId, `${base}/issues/${issueNumber}/comments?per_page=100`, {
      repository, permission: "Issues: read", preservePermission403: true,
    })
    const comments = commentsRes.ok ? await commentsRes.json() as Array<Record<string, unknown>> : []
    return {
      number: i.number,
      title: i.title,
      body: i.body,
      state: i.state,
      author: (i.user as { login?: string } | null)?.login,
      labels: ((i.labels as Array<{ name: string }>) ?? []).map(l => l.name),
      assignees: ((i.assignees as Array<{ login: string }>) ?? []).map(a => a.login),
      htmlUrl: i.html_url,
      comments: comments.map(c => ({ id: c.id, author: (c.user as { login?: string } | null)?.login, body: c.body, createdAt: c.created_at })),
    }
  })

  register("create_issue", {
    description: "Create a new GitHub issue.",
    inputSchema: {
      repository: GitHubRepoName,
      title: z.string().trim().min(1).max(256),
      body: z.string().optional(),
      labels: z.array(z.string().min(1)).optional(),
      assignees: z.array(z.string().min(1)).optional(),
    },
  }, async ({ repository, title, body, labels, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues`, {
      repository,
      method: "POST",
      body: JSON.stringify({ title, ...(body !== undefined ? { body } : {}), ...(labels ? { labels } : {}), ...(assignees ? { assignees } : {}) }),
    })
    const i = await readApiJson<{ number: number; html_url: string; title: string; state: string }>(res, "Issues: write")
    return { number: i.number, title: i.title, state: i.state, htmlUrl: i.html_url }
  })

  register("update_issue", {
    description: "Update a GitHub issue's title, body, state, labels, or assignees.",
    inputSchema: {
      repository: GitHubRepoName,
      issueNumber: z.number().int().positive(),
      title: z.string().trim().min(1).max(256).optional(),
      body: z.string().optional(),
      state: z.enum(["open", "closed"]).optional(),
      stateReason: z.enum(["completed", "not_planned", "reopened"]).optional(),
      labels: z.array(z.string().min(1)).optional(),
      assignees: z.array(z.string().min(1)).optional(),
    },
  }, async ({ repository, issueNumber, title, body, state, stateReason, labels, assignees }) => {
    const payload: Record<string, unknown> = {}
    if (title !== undefined) payload.title = title
    if (body !== undefined) payload.body = body
    if (state !== undefined) payload.state = state
    if (stateReason !== undefined) payload.state_reason = stateReason
    if (labels !== undefined) payload.labels = labels
    if (assignees !== undefined) payload.assignees = assignees
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${issueNumber}`, {
      repository, method: "PATCH", body: JSON.stringify(payload),
    })
    const i = await readApiJson<{ number: number; html_url: string; title: string; state: string }>(res, "Issues: write")
    return { number: i.number, title: i.title, state: i.state, htmlUrl: i.html_url }
  })

  register("comment_on_issue", {
    description: "Add a comment to a GitHub issue.",
    inputSchema: {
      repository: GitHubRepoName,
      issueNumber: z.number().int().positive(),
      body: z.string().min(1),
    },
  }, async ({ repository, issueNumber, body }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${issueNumber}/comments`, {
      repository, method: "POST", body: JSON.stringify({ body }), permission: "Issues: write",
    })
    const c = await readApiJson<{ id: number; html_url: string }>(res, "Issues: write")
    return { id: c.id, htmlUrl: c.html_url }
  })

  // --- Discussions (GitHub documents these only in its GraphQL API) ---

  register("list_discussions", {
    description: "List or search discussions in a repository, most recently updated first.",
    inputSchema: {
      repository: GitHubRepoName,
      query: z.string().trim().min(1).max(200).optional().describe("Words to find in discussion titles, bodies and comments"),
      perPage: z.number().int().min(1).max(100).optional().default(30),
      after: z.string().min(1).optional().describe("endCursor from the previous page"),
    },
  }, async ({ repository, query, perPage, after }) => {
    // Another scope qualifier would widen the search past the granted repository.
    if (query && /(?:^|[^\w])(?:repo|org|user|enterprise):/i.test(query)) {
      throw new GitHubToolGuidanceError("Search one repository at a time: set repository and leave repo:, org:, user: and enterprise: out of the query.", 400, "invalid_arguments")
    }
    const data = await discussionGraphql("Discussions: read", github.graphql<{ search: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
      nodes: Array<{
        number: number; title: string; url: string; closed: boolean; isAnswered: boolean | null; updatedAt: string
        author: { login: string } | null; category: { name: string }
        comments: { totalCount: number }; repository: { nameWithOwner: string }
      }>
    } }>(userId, `query($search:String!,$first:Int!,$after:String){
      search(type:DISCUSSION,query:$search,first:$first,after:$after){
        pageInfo{ hasNextPage endCursor }
        nodes{ ... on Discussion {
          number title url closed isAnswered updatedAt author{login} category{name}
          comments{totalCount} repository{nameWithOwner}
        } }
      }
    }`, { search: `repo:${repository} sort:updated-desc ${query ?? ""}`.trim(), first: perPage, after }, repository, undefined, "Discussions: read"))
    return {
      discussions: data.search.nodes
        .filter(d => d.repository.nameWithOwner.toLowerCase() === repository.toLowerCase())
        .map(d => ({
          number: d.number, title: d.title, author: d.author?.login, category: d.category.name, closed: d.closed,
          isAnswered: d.isAnswered, commentCount: d.comments.totalCount, htmlUrl: d.url, updatedAt: d.updatedAt,
        })),
      pageInfo: data.search.pageInfo,
    }
  })

  register("view_discussion", {
    description: "View a GitHub discussion with a page of its comments and all of their replies. When commentsPageInfo.hasNextPage is true, pass its endCursor as commentsAfter for the next page.",
    inputSchema: {
      repository: GitHubRepoName,
      discussionNumber: z.number().int().positive(),
      commentsAfter: z.string().min(1).optional(),
    },
  }, async ({ repository, discussionNumber, commentsAfter }) => {
    const d = await readDiscussion(github, userId, repository, discussionNumber, commentsAfter)
    for (const comment of d.comments.nodes) {
      for await (const replies of laterReplies(github, userId, repository, comment)) comment.replies.nodes.push(...replies)
    }
    const entry = (c: DiscussionReply) => ({ id: c.databaseId, author: c.author?.login, body: c.body, createdAt: c.createdAt, htmlUrl: c.url })
    return {
      number: d.number,
      title: d.title,
      body: d.body,
      closed: d.closed,
      locked: d.locked,
      author: d.author?.login,
      category: d.category.name,
      htmlUrl: d.url,
      comments: d.comments.nodes.map(c => ({ ...entry(c), isAnswer: c.isAnswer, replies: c.replies.nodes.map(entry) })),
      commentsPageInfo: d.comments.pageInfo,
    }
  })

  register("comment_on_discussion", {
    description: "Add a comment to a GitHub discussion, or reply in an existing comment's thread (replyTo).",
    inputSchema: {
      repository: GitHubRepoName,
      discussionNumber: z.number().int().positive(),
      body: z.string().min(1),
      replyTo: z.number().int().positive().optional().describe("Comment ID to reply to, as in a #discussioncomment-<id> link"),
    },
  }, async ({ repository, discussionNumber, body, replyTo }) => {
    const target = await discussionTarget(github, userId, repository, discussionNumber, replyTo)
    const data = await discussionGraphql("Discussions: write",
      github.graphql<{ addDiscussionComment?: { comment?: { databaseId: number | null; url: string } | null } }>(
        userId,
        `mutation($discussionId:ID!,$replyToId:ID,$body:String!){
          addDiscussionComment(input:{discussionId:$discussionId,replyToId:$replyToId,body:$body}){ comment{ databaseId url } }
        }`,
        { ...target, body },
        repository,
        "discussions",
      ))
    const comment = data.addDiscussionComment?.comment
    if (!comment) throw new GitHubAccessError("GitHub did not confirm the comment was posted.")
    return { id: comment.databaseId, htmlUrl: comment.url }
  })

  register("list_labels", {
    description: "List labels defined on a GitHub repository.",
    inputSchema: {
      repository: GitHubRepoName,
      perPage: z.number().int().min(1).max(100).optional().default(100),
    },
  }, async ({ repository, perPage }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/labels?per_page=${perPage}`, { repository })
    const items = await readApiJson<Array<{ name: string; color: string; description: string | null }>>(res)
    return items.map(l => ({ name: l.name, color: l.color, description: l.description ?? "" }))
  })

  register("create_label", {
    description: "Create a label on a GitHub repository.",
    inputSchema: {
      repository: GitHubRepoName,
      name: z.string().trim().min(1).max(50),
      color: z.string().regex(/^[0-9a-fA-F]{6}$/).describe("6-character hex color without leading #"),
      description: z.string().max(100).optional(),
    },
  }, async ({ repository, name, color, description }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/labels`, {
      repository, method: "POST", body: JSON.stringify({ name, color, ...(description ? { description } : {}) }),
    })
    const l = await readApiJson<{ name: string; color: string; description: string | null }>(res, "Issues: write")
    return { name: l.name, color: l.color, description: l.description ?? "" }
  })

  // --- Releases & Tags ---

  register("list_releases", {
    description: "List GitHub releases for a repository.",
    inputSchema: {
      repository: GitHubRepoName,
      perPage: z.number().int().min(1).max(100).optional().default(20),
    },
  }, async ({ repository, perPage }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/releases?per_page=${perPage}`, { repository })
    const items = await readApiJson<Array<Record<string, unknown>>>(res)
    return items.map(r => ({
      id: r.id, tagName: r.tag_name, name: r.name, draft: r.draft, prerelease: r.prerelease,
      htmlUrl: r.html_url, publishedAt: r.published_at,
    }))
  })

  register("create_release", {
    description: "Create a GitHub release (tag, title, notes, draft/prerelease).",
    inputSchema: {
      repository: GitHubRepoName,
      tagName: z.string().trim().min(1),
      targetCommitish: z.string().trim().min(1).optional(),
      name: z.string().optional(),
      body: z.string().optional(),
      draft: z.boolean().optional().default(false),
      prerelease: z.boolean().optional().default(false),
      generateReleaseNotes: z.boolean().optional().default(false),
    },
  }, async ({ repository, tagName, targetCommitish, name, body, draft, prerelease, generateReleaseNotes }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/releases`, {
      repository,
      method: "POST",
      body: JSON.stringify({
        tag_name: tagName,
        ...(targetCommitish ? { target_commitish: targetCommitish } : {}),
        ...(name ? { name } : {}),
        ...(body !== undefined ? { body } : {}),
        draft,
        prerelease,
        generate_release_notes: generateReleaseNotes,
      }),
    })
    const r = await readApiJson<{ id: number; tag_name: string; html_url: string; draft: boolean }>(res)
    return { id: r.id, tagName: r.tag_name, draft: r.draft, htmlUrl: r.html_url }
  })
}
