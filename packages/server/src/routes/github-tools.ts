import timers from "node:timers/promises"
import { aborted } from "node:util"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { GitHubRepoName, toolErrorContent, type GitHubActionErrorReason, type GitHubChecksErrorClass, type GitHubClassifiedAction } from "@moyai/shared"
import { z } from "zod"
import { GitHubAccessError, GitHubApiError, githubHttpFailureStatus, type GitHubAccess } from "../github.js"

const MAX_POLL_TIMEOUT_SECONDS = 240
const MAX_POLL_REQUEST_TIMEOUT_MS = 30_000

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

function failedChecks(errorClass: GitHubChecksErrorClass, message: string) {
  return { isError: true, content: [toolErrorContent(errorClass, message)] }
}

function prChecksError(error: unknown): GitHubChecksErrorClass {
  const status = error instanceof GitHubApiError ? error.failureStatus
    : error instanceof GitHubAccessError ? error.statusCode : undefined
  switch (status) {
    case 401:
    case 403: return "github.checks_access_denied"
    case 404: return "github.checks_not_found"
    case 429: return "github.checks_rate_limited"
    default: return status !== undefined && status >= 400 && status < 500
      ? "github.checks_request_rejected" : "github.checks_unavailable"
  }
}

function githubActionFailure(error: unknown, action: GitHubClassifiedAction): GitHubActionErrorReason {
  const status = error instanceof GitHubApiError ? error.failureStatus
    : error instanceof GitHubAccessError ? error.statusCode : undefined
  switch (status) {
    case 400: return "invalid_arguments"
    case 401:
    case 403: return "access_denied"
    case 404: return "not_found"
    case 405: return action === "merge_pr" ? "not_mergeable" : "conflict"
    case 409: return "conflict"
    case 422: return "validation_failed"
    case 429: return "rate_limited"
    default: return status !== undefined && status >= 500 ? "unavailable" : "failed"
  }
}

type ClassifiedAction = GitHubClassifiedAction | "pr_checks"

function fail(error: unknown, action?: ClassifiedAction) {
  const message = error instanceof GitHubAccessError
    ? error.message
    : error instanceof Error ? error.message : "GitHub request failed."
  if (action === "pr_checks") return failedChecks(prChecksError(error), message)
  const content = action
    ? toolErrorContent(`github.${action}_${githubActionFailure(error, action)}`, message)
    : { type: "text" as const, text: message }
  return { isError: true, content: [content] }
}

export async function readApiJson<T = unknown>(response: Response): Promise<T> {
  const text = await response.text()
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
    throw new GitHubApiError(`GitHub API error (${response.status}): ${detail}`,
      response.status >= 400 && response.status < 500 ? response.status : 502, githubHttpFailureStatus(response, detail))
  }
  return parsed as T
}

async function fetchChecksSnapshot(github: GitHubAccess, userId: string, repository: string, ref: string, signal?: AbortSignal) {
  const base = repoPath(repository)
  const [runsRes, statusRes] = await Promise.all([
    github.apiRequest(userId, `${base}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`, { repository, signal }),
    github.apiRequest(userId, `${base}/commits/${encodeURIComponent(ref)}/status`, { repository, signal }),
  ])
  const [runs, status] = await Promise.all([
    readApiJson<{ check_runs: Array<Record<string, unknown>> }>(runsRes),
    readApiJson<{ state: string; statuses: Array<Record<string, unknown>> }>(statusRes),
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
) {
  const intervalMs = Math.min(Math.max(pollIntervalSeconds, 2), 60) * 1_000
  let lastSnap: Awaited<ReturnType<typeof fetchChecksSnapshot>> | undefined
  for (;;) {
    const remainingAtPollStart = deadline - Date.now()
    const signal = lastSnap
      ? AbortSignal.timeout(Math.min(MAX_POLL_REQUEST_TIMEOUT_MS, Math.max(1, remainingAtPollStart)))
      : undefined
    try {
      const snapshot = fetchChecksSnapshot(github, userId, repository, ref, signal)
      lastSnap = await (signal ? Promise.race([
        snapshot,
        aborted(signal, snapshot).then(() => { throw signal.reason }),
      ]) : snapshot)
    } catch (error) {
      const pollAborted = signal?.aborted
      const deadlineReached = (pollAborted && remainingAtPollStart <= MAX_POLL_REQUEST_TIMEOUT_MS) || Date.now() >= deadline
      if (lastSnap && deadlineReached && (pollAborted ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")))) {
        return { ...lastSnap, timedOut: true }
      }
      throw error
    }
    if (wait === "none" || (wait === "failure" && lastSnap.failed) || !lastSnap.pending) return lastSnap
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ...lastSnap, timedOut: true }
    if (remaining <= intervalMs) {
      for (let left = remaining; left > 0; left = deadline - Date.now()) {
        await timers.setTimeout(left)
      }
      return { ...lastSnap, timedOut: true }
    }
    await timers.setTimeout(intervalMs)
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
  }`, { ...splitRepo(repository), number: prNumber, after, includeComments }, repository)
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
const ownerWriteChecks = new Map<string, { expires: number; allowed: Promise<boolean> }>()

export function actAsGitHubApp(github: GitHubAccess, ownerId: string, runId: string): GitHubAccess {
  const canWrite = (repository: string) => {
    const now = Date.now()
    for (const [key, entry] of ownerWriteChecks) if (entry.expires <= now) ownerWriteChecks.delete(key)
    const key = JSON.stringify([runId, ownerId, repository.toLowerCase()])
    const cached = ownerWriteChecks.get(key)
    if (cached) return cached.allowed
    // Cache a definite answer only. A failed lookup denies every caller waiting
    // on it, then drops out of the cache so the next call retries.
    const entry = { expires: now + OWNER_WRITE_TTL_MS, allowed: Promise.resolve(false) }
    entry.allowed = github.linkedUserPermissions(ownerId, repository)
      .then(permissions => permissions?.push === true || permissions?.maintain === true || permissions?.admin === true, () => {
        if (ownerWriteChecks.get(key) === entry) ownerWriteChecks.delete(key)
        return false
      })
    ownerWriteChecks.set(key, entry)
    return entry.allowed
  }
  const apiRequest: GitHubAccess["apiRequest"] = async (_userId, path, options) => {
    const method = (options.method ?? "GET").toUpperCase()
    const write = path === "/graphql" ? !!options.graphqlMutation : method !== "GET" && method !== "HEAD"
    if (write && !await canWrite(options.repository)) {
      throw new GitHubAccessError("The bot owner needs write access to this repository for the bot to change it as the Moyai GitHub App.", 403)
    }
    return github.apiRequest(undefined, path, options)
  }
  return new Proxy(github, {
    get(target, property, receiver) {
      return property === "apiRequest" ? apiRequest : Reflect.get(target, property, receiver)
    },
  })
}

export function registerGitHubTools(server: McpServer, github: GitHubAccess, userId: string, repositories: string[]): void {
  const allowed = new Set(repositories.map(repo => repo.toLowerCase()))
  const wrap = <T>(fn: (input: T) => Promise<unknown>, action?: ClassifiedAction) => async (input: T) => {
    try {
      if (input && typeof input === "object" && "repository" in input &&
          (typeof input.repository !== "string" || !allowed.has(input.repository.toLowerCase()))) {
        const message = "This repository is outside the run's GitHub grant."
        if (action === "pr_checks") return failedChecks("github.checks_repo_outside_grant", message)
        throw new GitHubAccessError(message, 403)
      }
      return ok(await fn(input))
    } catch (error) {
      return fail(error, action)
    }
  }

  // --- Repositories & Metadata ---

  server.registerTool("github_list_repos", {
    description: "List GitHub repositories accessible in this workspace, optionally filtered by a substring query.",
    inputSchema: {
      query: z.string().optional().describe("Optional case-insensitive filter matched against repository fullName or description"),
      limit: z.number().int().min(1).max(200).optional().describe("Max repositories to return (default 50)"),
    },
  }, wrap(async ({ query, limit }) => {
    const catalog = await github.repositoryCatalog(userId)
    const needle = query?.trim().toLowerCase()
    const filtered = catalog.repositories.filter(r => allowed.has(r.fullName.toLowerCase()) &&
      (!needle || r.fullName.toLowerCase().includes(needle) || r.description.toLowerCase().includes(needle)))
    return {
      organization: catalog.organization,
      total: filtered.length,
      repositories: filtered.slice(0, limit ?? 50),
    }
  }))

  server.registerTool("github_repo_info", {
    description: "Get repository metadata (default branch, visibility, archive status, topics, open issues, permissions).",
    inputSchema: { repository: GitHubRepoName },
  }, wrap(async ({ repository }) => {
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
  }))

  server.registerTool("github_branch_protection", {
    description: "Read branch protection rules for a branch (defaults to the repository default branch).",
    inputSchema: {
      repository: GitHubRepoName,
      branch: z.string().trim().min(1).optional(),
    },
  }, wrap(async ({ repository, branch }) => {
    let target = branch
    if (!target) {
      const repoRes = await github.apiRequest(userId, repoPath(repository), { repository })
      const repo = await readApiJson<{ default_branch: string }>(repoRes)
      target = repo.default_branch
    }
    const res = await github.apiRequest(userId, `${repoPath(repository)}/branches/${encodeURIComponent(target)}/protection`, { repository })
    if (res.status === 404) return { repository, branch: target, protected: false }
    if (res.status === 403) return { repository, branch: target, protected: "unknown", note: "Branch protection requires Administration: read permission on the GitHub App or user admin access." }
    return { repository, branch: target, protected: true, rules: await readApiJson(res) }
  }))

  server.registerTool("github_fetch_pr_template", {
    description: "Fetch the repository's pull request template (if one exists).",
    inputSchema: {
      repository: GitHubRepoName,
      ref: z.string().trim().min(1).optional().describe("Branch or commit SHA to read the template from"),
    },
  }, wrap(async ({ repository, ref }) => {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
    for (const templatePath of PR_TEMPLATE_PATHS) {
      const res = await github.apiRequest(userId, `${repoPath(repository)}/contents/${templatePath}${query}`, { repository })
      if (!res.ok) continue
      const data = await res.json() as { content?: string; encoding?: string; path?: string }
      if (data.content && data.encoding === "base64") {
        return { found: true, path: data.path ?? templatePath, content: Buffer.from(data.content, "base64").toString("utf8") }
      }
    }
    return { found: false, content: "" }
  }))

  // --- Pull Request Lifecycle ---

  server.registerTool("github_list_prs", {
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
  }, wrap(async ({ repository, state, head, base, author, query, perPage, page }) => {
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
  }))

  server.registerTool("github_view_pr", {
    description: "Inspect a pull request, including CI checks and up to 50 review threads with GraphQL IDs. Failed optional lookups return null and are listed in unavailable. When reviewThreadsPageInfo.hasNextPage is true, pass its endCursor as threadsAfter for the next page.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      includeChecks: z.boolean().optional().default(true),
      includeThreads: z.boolean().optional().default(true),
      threadsAfter: z.string().min(1).optional(),
    },
  }, wrap(async ({ repository, prNumber, includeChecks, includeThreads, threadsAfter }) => {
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
        const res = await github.apiRequest(userId, `${base}/issues/${prNumber}/comments?per_page=50`, { repository })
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
  }))

  server.registerTool("github_pr_events", {
    description: "Fetch paginated PR comments, inline review comments, reviews, or commits.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      kind: z.enum(["issue_comments", "review_comments", "reviews", "commits", "files"]),
      perPage: z.number().int().min(1).max(100).optional().default(30),
      page: z.number().int().min(1).optional().default(1),
    },
  }, wrap(async ({ repository, prNumber, kind, perPage, page }) => {
    const base = repoPath(repository)
    const suffix = kind === "issue_comments" ? `issues/${prNumber}/comments`
      : kind === "review_comments" ? `pulls/${prNumber}/comments`
      : kind === "reviews" ? `pulls/${prNumber}/reviews`
      : kind === "commits" ? `pulls/${prNumber}/commits`
      : `pulls/${prNumber}/files`
    const res = await github.apiRequest(userId, `${base}/${suffix}?per_page=${perPage}&page=${page}`, { repository })
    return readApiJson(res)
  }))

  server.registerTool("github_update_pr", {
    description: "Update a pull request's title, body, and/or base branch.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      title: z.string().trim().min(1).max(256).optional(),
      body: z.string().max(65_536).optional(),
      base: z.string().trim().min(1).optional().describe("New base branch name"),
    },
  }, wrap(async ({ repository, prNumber, title, body, base }) => {
    const payload: Record<string, unknown> = {}
    if (title !== undefined) payload.title = title
    if (body !== undefined) payload.body = body
    if (base !== undefined) payload.base = base
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify(payload),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, title: pr.title, base: (pr.base as { ref?: string })?.ref, state: pr.state, htmlUrl: pr.html_url }
  }))

  server.registerTool("github_mark_pr_ready", {
    description: "Mark a draft pull request as ready for review.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, wrap(async ({ repository, prNumber }) => {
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
  }))

  server.registerTool("github_convert_pr_to_draft", {
    description: "Convert an open pull request to draft.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, wrap(async ({ repository, prNumber }) => {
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
  }))

  server.registerTool("github_close_pr", {
    description: "Close an open pull request.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, wrap(async ({ repository, prNumber }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify({ state: "closed" }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, state: pr.state, htmlUrl: pr.html_url }
  }, "close_pr"))

  server.registerTool("github_reopen_pr", {
    description: "Reopen a closed pull request.",
    inputSchema: { repository: GitHubRepoName, prNumber: z.number().int().positive() },
  }, wrap(async ({ repository, prNumber }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, {
      repository, method: "PATCH", body: JSON.stringify({ state: "open" }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return { number: pr.number, state: pr.state, htmlUrl: pr.html_url }
  }))

  server.registerTool("github_merge_pr", {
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
  }, wrap(async ({ repository, prNumber, mergeMethod, commitTitle, commitMessage, sha, autoMerge }) => {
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
      )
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
  }, "merge_pr"))

  // --- PR Triage, Comments & Reviews ---

  server.registerTool("github_add_labels", {
    description: "Add labels to a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      labels: z.array(z.string().min(1)).min(1),
    },
  }, wrap(async ({ repository, number, labels }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/labels`, {
      repository, method: "POST", body: JSON.stringify({ labels }),
    })
    const result = await readApiJson<Array<{ name: string }>>(res)
    return { number, labels: result.map(l => l.name) }
  }))

  server.registerTool("github_remove_labels", {
    description: "Remove one or more labels from a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      labels: z.array(z.string().min(1)).min(1),
    },
  }, wrap(async ({ repository, number, labels }) => {
    for (const label of labels) {
      const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/labels/${encodeURIComponent(label)}`, {
        repository, method: "DELETE",
      })
      if (res.status !== 404 && !res.ok) await readApiJson(res)
    }
    return { number, removed: labels }
  }))

  server.registerTool("github_request_reviewers", {
    description: "Request individual users or teams to review a pull request.",
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      reviewers: z.array(z.string().min(1)).optional().default([]),
      teamReviewers: z.array(z.string().min(1)).optional().default([]),
    },
  }, wrap(async ({ repository, prNumber, reviewers, teamReviewers }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}/requested_reviewers`, {
      repository, method: "POST", body: JSON.stringify({ reviewers, team_reviewers: teamReviewers }),
    })
    const pr = await readApiJson<Record<string, unknown>>(res)
    return {
      prNumber,
      requestedReviewers: ((pr.requested_reviewers as Array<{ login: string }>) ?? []).map(r => r.login),
      requestedTeams: ((pr.requested_teams as Array<{ slug: string }>) ?? []).map(t => t.slug),
    }
  }))

  server.registerTool("github_add_assignees", {
    description: "Add assignees to a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      assignees: z.array(z.string().min(1)).min(1),
    },
  }, wrap(async ({ repository, number, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/assignees`, {
      repository, method: "POST", body: JSON.stringify({ assignees }),
    })
    const data = await readApiJson<{ assignees?: Array<{ login: string }> }>(res)
    return { number, assignees: (data.assignees ?? []).map(a => a.login) }
  }))

  server.registerTool("github_remove_assignees", {
    description: "Remove assignees from a pull request or issue.",
    inputSchema: {
      repository: GitHubRepoName,
      number: z.number().int().positive(),
      assignees: z.array(z.string().min(1)).min(1),
    },
  }, wrap(async ({ repository, number, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${number}/assignees`, {
      repository, method: "DELETE", body: JSON.stringify({ assignees }),
    })
    const data = await readApiJson<{ assignees?: Array<{ login: string }> }>(res)
    return { number, assignees: (data.assignees ?? []).map(a => a.login) }
  }))

  server.registerTool("github_comment_on_pr", {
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
  }, wrap(async ({ repository, prNumber, body, inReplyTo, path, line, startLine, side, commitId, resolveThreadId }) => {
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
          repository, method: "POST", body: JSON.stringify({ body }),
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
  }))

  server.registerTool("github_edit_comment", {
    description: "Edit an existing issue/PR comment or inline PR review comment.",
    inputSchema: {
      repository: GitHubRepoName,
      commentId: z.number().int().positive(),
      body: z.string().min(1),
      kind: z.enum(["issue_comment", "review_comment"]).optional().default("issue_comment"),
    },
  }, wrap(async ({ repository, commentId, body, kind }) => {
    const segment = kind === "review_comment" ? "pulls/comments" : "issues/comments"
    const res = await github.apiRequest(userId, `${repoPath(repository)}/${segment}/${commentId}`, {
      repository, method: "PATCH", body: JSON.stringify({ body }),
    })
    const c = await readApiJson<{ id: number; html_url: string }>(res)
    return { id: c.id, htmlUrl: c.html_url }
  }))

  server.registerTool("github_delete_comment", {
    description: "Delete an existing issue/PR comment or inline PR review comment.",
    inputSchema: {
      repository: GitHubRepoName,
      commentId: z.number().int().positive(),
      kind: z.enum(["issue_comment", "review_comment"]).optional().default("issue_comment"),
    },
  }, wrap(async ({ repository, commentId, kind }) => {
    const segment = kind === "review_comment" ? "pulls/comments" : "issues/comments"
    const res = await github.apiRequest(userId, `${repoPath(repository)}/${segment}/${commentId}`, {
      repository, method: "DELETE",
    })
    if (!res.ok) await readApiJson(res)
    return { deleted: true, commentId, kind }
  }))

  server.registerTool("github_submit_pr_review", {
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
  }, wrap(async ({ repository, prNumber, event, body, commitId, comments }) => {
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
    return { id: review.id, state: review.state, htmlUrl: review.html_url }
  }))

  // --- CI, Checks & Actions ---

  server.registerTool("github_pr_checks", {
    description: `Get CI check runs and commit statuses for a pull request, with optional server-side polling until completion or first failure (capped at ${MAX_POLL_TIMEOUT_SECONDS} seconds).`,
    inputSchema: {
      repository: GitHubRepoName,
      prNumber: z.number().int().positive(),
      wait: z.enum(["none", "all", "failure"]).optional().default("none"),
      timeoutSeconds: z.number().int().min(1).max(600).optional().default(180),
      pollIntervalSeconds: z.number().int().min(2).max(60).optional().default(15),
    },
  }, wrap(async ({ repository, prNumber, wait, timeoutSeconds, pollIntervalSeconds }) => {
    const deadline = checksDeadline(timeoutSeconds)
    const prRes = await github.apiRequest(userId, `${repoPath(repository)}/pulls/${prNumber}`, { repository })
    const pr = await readApiJson<{ head: { sha: string } }>(prRes)
    return pollChecks(github, userId, repository, pr.head.sha, wait, deadline, pollIntervalSeconds)
  }, "pr_checks"))

  server.registerTool("github_commit_checks", {
    description: `Get CI check runs and commit statuses for a commit SHA or branch ref, with optional server-side polling (capped at ${MAX_POLL_TIMEOUT_SECONDS} seconds).`,
    inputSchema: {
      repository: GitHubRepoName,
      ref: z.string().trim().min(1),
      wait: z.enum(["none", "all", "failure"]).optional().default("none"),
      timeoutSeconds: z.number().int().min(1).max(600).optional().default(180),
      pollIntervalSeconds: z.number().int().min(2).max(60).optional().default(15),
    },
  }, wrap(async ({ repository, ref, wait, timeoutSeconds, pollIntervalSeconds }) =>
    pollChecks(github, userId, repository, ref, wait, checksDeadline(timeoutSeconds), pollIntervalSeconds)))

  server.registerTool("github_ci_job_logs", {
    description: "Fetch plain-text logs for a GitHub Actions job by jobId.",
    inputSchema: {
      repository: GitHubRepoName,
      jobId: z.number().int().positive(),
      tailLines: z.number().int().min(1).max(2_000).optional().default(200),
    },
  }, wrap(async ({ repository, jobId, tailLines }) => {
    const logs = await github.fetchJobLogs(userId, repository, jobId)
    const text = typeof logs === "string" ? logs : await readApiJson<never>(logs)
    const lines = text.split("\n")
    const sliced = lines.length > tailLines ? lines.slice(-tailLines) : lines
    return { jobId, totalLines: lines.length, returnedLines: sliced.length, logs: sliced.join("\n") }
  }))

  server.registerTool("github_workflow_runs", {
    description: "List GitHub Actions workflow runs, rerun a workflow run (or failed jobs), or dispatch a workflow.",
    inputSchema: {
      repository: GitHubRepoName,
      action: z.enum(["list", "rerun", "rerun_failed", "dispatch"]).optional().default("list"),
      branch: z.string().optional(),
      runId: z.number().int().positive().optional(),
      workflowId: z.union([z.string().min(1), z.number().int().positive()]).optional(),
      ref: z.string().optional(),
      inputs: z.record(z.string(), z.unknown()).optional(),
      perPage: z.number().int().min(1).max(100).optional().default(20),
    },
  }, wrap(async ({ repository, action, branch, runId, workflowId, ref, inputs, perPage }) => {
    const base = repoPath(repository)
    if (action === "list") {
      const params = new URLSearchParams({ per_page: String(perPage) })
      if (branch) params.set("branch", branch)
      const res = await github.apiRequest(userId, `${base}/actions/runs?${params}`, { repository })
      const data = await readApiJson<{ workflow_runs?: Array<Record<string, unknown>> }>(res)
      return (data.workflow_runs ?? []).map(r => ({
        id: r.id, name: r.name, status: r.status, conclusion: r.conclusion,
        headBranch: r.head_branch, headSha: r.head_sha, htmlUrl: r.html_url, createdAt: r.created_at,
      }))
    }
    if (action === "rerun" || action === "rerun_failed") {
      if (!runId) throw new GitHubAccessError("runId is required to rerun a workflow.", 400)
      const suffix = action === "rerun_failed" ? "rerun-failed-jobs" : "rerun"
      const res = await github.apiRequest(userId, `${base}/actions/runs/${runId}/${suffix}`, { repository, method: "POST" })
      if (!res.ok) await readApiJson(res)
      return { ok: true, action, runId }
    }
    if (!workflowId || !ref) throw new GitHubAccessError("workflowId and ref are required to dispatch a workflow.", 400)
    const res = await github.apiRequest(userId, `${base}/actions/workflows/${encodeURIComponent(String(workflowId))}/dispatches`, {
      repository, method: "POST", body: JSON.stringify({ ref, inputs: inputs ?? {} }),
    })
    if (!res.ok) await readApiJson(res)
    return { ok: true, action, workflowId, ref }
  }, "workflow_runs"))

  // --- Issues & Repository Labels ---

  server.registerTool("github_list_issues", {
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
  }, wrap(async ({ repository, state, labels, assignee, creator, perPage, page }) => {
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
  }))

  server.registerTool("github_view_issue", {
    description: "View a GitHub issue and its comments.",
    inputSchema: { repository: GitHubRepoName, issueNumber: z.number().int().positive() },
  }, wrap(async ({ repository, issueNumber }) => {
    const base = repoPath(repository)
    const [issueRes, commentsRes] = await Promise.all([
      github.apiRequest(userId, `${base}/issues/${issueNumber}`, { repository }),
      github.apiRequest(userId, `${base}/issues/${issueNumber}/comments?per_page=100`, { repository }),
    ])
    const i = await readApiJson<Record<string, unknown>>(issueRes)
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
  }))

  server.registerTool("github_create_issue", {
    description: "Create a new GitHub issue.",
    inputSchema: {
      repository: GitHubRepoName,
      title: z.string().trim().min(1).max(256),
      body: z.string().optional(),
      labels: z.array(z.string().min(1)).optional(),
      assignees: z.array(z.string().min(1)).optional(),
    },
  }, wrap(async ({ repository, title, body, labels, assignees }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues`, {
      repository,
      method: "POST",
      body: JSON.stringify({ title, ...(body !== undefined ? { body } : {}), ...(labels ? { labels } : {}), ...(assignees ? { assignees } : {}) }),
    })
    const i = await readApiJson<{ number: number; html_url: string; title: string; state: string }>(res)
    return { number: i.number, title: i.title, state: i.state, htmlUrl: i.html_url }
  }))

  server.registerTool("github_update_issue", {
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
  }, wrap(async ({ repository, issueNumber, title, body, state, stateReason, labels, assignees }) => {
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
    const i = await readApiJson<{ number: number; html_url: string; title: string; state: string }>(res)
    return { number: i.number, title: i.title, state: i.state, htmlUrl: i.html_url }
  }))

  server.registerTool("github_comment_on_issue", {
    description: "Add a comment to a GitHub issue.",
    inputSchema: {
      repository: GitHubRepoName,
      issueNumber: z.number().int().positive(),
      body: z.string().min(1),
    },
  }, wrap(async ({ repository, issueNumber, body }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/issues/${issueNumber}/comments`, {
      repository, method: "POST", body: JSON.stringify({ body }),
    })
    const c = await readApiJson<{ id: number; html_url: string }>(res)
    return { id: c.id, htmlUrl: c.html_url }
  }))

  server.registerTool("github_list_labels", {
    description: "List labels defined on a GitHub repository.",
    inputSchema: {
      repository: GitHubRepoName,
      perPage: z.number().int().min(1).max(100).optional().default(100),
    },
  }, wrap(async ({ repository, perPage }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/labels?per_page=${perPage}`, { repository })
    const items = await readApiJson<Array<{ name: string; color: string; description: string | null }>>(res)
    return items.map(l => ({ name: l.name, color: l.color, description: l.description ?? "" }))
  }))

  server.registerTool("github_create_label", {
    description: "Create a label on a GitHub repository.",
    inputSchema: {
      repository: GitHubRepoName,
      name: z.string().trim().min(1).max(50),
      color: z.string().regex(/^[0-9a-fA-F]{6}$/).describe("6-character hex color without leading #"),
      description: z.string().max(100).optional(),
    },
  }, wrap(async ({ repository, name, color, description }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/labels`, {
      repository, method: "POST", body: JSON.stringify({ name, color, ...(description ? { description } : {}) }),
    })
    const l = await readApiJson<{ name: string; color: string; description: string | null }>(res)
    return { name: l.name, color: l.color, description: l.description ?? "" }
  }))

  // --- Releases & Tags ---

  server.registerTool("github_list_releases", {
    description: "List GitHub releases for a repository.",
    inputSchema: {
      repository: GitHubRepoName,
      perPage: z.number().int().min(1).max(100).optional().default(20),
    },
  }, wrap(async ({ repository, perPage }) => {
    const res = await github.apiRequest(userId, `${repoPath(repository)}/releases?per_page=${perPage}`, { repository })
    const items = await readApiJson<Array<Record<string, unknown>>>(res)
    return items.map(r => ({
      id: r.id, tagName: r.tag_name, name: r.name, draft: r.draft, prerelease: r.prerelease,
      htmlUrl: r.html_url, publishedAt: r.published_at,
    }))
  }))

  server.registerTool("github_create_release", {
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
  }, wrap(async ({ repository, tagName, targetCommitish, name, body, draft, prerelease, generateReleaseNotes }) => {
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
  }))
}
