import type { PullRequestAction, PullRequestCheck, PullRequestDetails, PullRequestFile, PullRequestMergeMethod, PullRequestMergeState, PullRequestRef, PullRequestReview } from "@moyai/shared"
import { z } from "zod"
import { GitHubAccessError, GitHubApiError, type GitHubAccess } from "./github.js"
import { isReviewBotCheck, reviewBots } from "./review-bots.js"
import { readApiJson, repoPath } from "./routes/github-tools.js"

const PAGE = 100
const MAX_FILES = 300
const MAX_REVIEWS = 1_000
const MAX_CHECKS = 1_000
const MAX_COMMENTS = 1_000
const GITHUB_ACTIONS_APP = 15368

const PullSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  body_html: z.string().nullish(),
  user: z.object({ login: z.string() }).nullable(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  draft: z.boolean().default(false),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().default("unknown"),
  head: z.object({ ref: z.string(), sha: z.string() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
  additions: z.number(),
  deletions: z.number(),
  changed_files: z.number(),
})
const FileSchema = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  sha: z.string().nullable(),
  patch: z.string().optional(),
})
const RepositorySchema = z.object({
  // GitHub leaves these out without write access.
  allow_squash_merge: z.boolean(), allow_merge_commit: z.boolean(), allow_rebase_merge: z.boolean(),
})
const CommentSchema = z.object({ user: z.object({ login: z.string() }).nullable(), body: z.string().nullable(), html_url: z.string() })
const BranchRulesSchema = z.object({
  type: z.string(), parameters: z.object({ allowed_merge_methods: z.string().array().optional() }).passthrough().nullish(),
}).array()
const ReviewSchema = z.object({ user: z.object({ login: z.string() }).nullable(), state: z.string() })

const fileStatus: Record<string, PullRequestFile["status"]> = {
  added: "added", copied: "added", removed: "deleted", renamed: "renamed",
}

function checkState(status: string, conclusion: string | null): PullRequestCheck["state"] {
  if (status !== "completed") return "pending"
  if (conclusion === "success") return "passed"
  return conclusion === "neutral" || conclusion === "skipped" ? "skipped" : "failed"
}

const CheckRunsSchema = z.object({
  check_runs: z.object({
    id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), html_url: z.string().nullish(),
    app: z.object({ id: z.number(), slug: z.string().optional() }).nullish(), check_suite: z.object({ id: z.number() }).nullish(),
  }).array(),
}).transform(page => page.check_runs)
const WorkflowRunsSchema = z.object({
  workflow_runs: z.object({ check_suite_id: z.number().nullish(), workflow_id: z.number(), event: z.string() }).array(),
}).transform(page => page.workflow_runs)
type WorkflowRuns = z.output<typeof WorkflowRunsSchema>
const StatusesSchema = z.object({
  statuses: z.object({ context: z.string(), state: z.string(), target_url: z.string().nullish() }).array(),
}).transform(page => page.statuses)

/**
 * One entry per check. A rerun replaces the run it superseded, which GitHub still returns. Different apps and
 * workflows can use the same check name, so only a newer run of the same workflow, or from the same app, replaces one.
 */
export function latestChecks(checkRuns: z.output<typeof CheckRunsSchema>, statuses: z.output<typeof StatusesSchema>,
  workflowRuns: WorkflowRuns | null): PullRequestCheck[] {
  const suites = new Map(workflowRuns?.map(run => [run.check_suite_id, `${run.workflow_id}:${run.event}`]))
  const source = (run: typeof checkRuns[number]) => {
    const suite = run.check_suite?.id
    // GitHub Actions opens a suite per workflow run. One it doesn't list stays separate, so its failure still shows.
    return suites.get(suite) ?? (run.app?.id === GITHUB_ACTIONS_APP ? `suite:${suite}` : `app:${run.app?.id}`)
  }
  const runs = new Map<string, typeof checkRuns[number]>()
  for (const run of checkRuns) {
    const key = JSON.stringify([source(run), run.name])
    const previous = runs.get(key)
    // Run IDs increase, while a queued rerun may not have a start time yet.
    if (!previous || run.id > previous.id) runs.set(key, run)
  }
  return [
    ...[...runs.values()].map(run => ({
      name: run.name,
      // Bugbot reports findings as neutral.
      state: isReviewBotCheck(run) && run.conclusion === "neutral" ? "failed" as const : checkState(run.status, run.conclusion),
      ...(run.html_url && { url: run.html_url }),
    })),
    ...statuses.map(status => ({
      name: status.context,
      state: status.state === "success" ? "passed" as const : status.state === "pending" ? "pending" as const : "failed" as const,
      ...(status.target_url && { url: status.target_url }),
    })),
  ]
}

/** Each reviewer's standing verdict. A later comment keeps it and a dismissal clears it, as on GitHub. */
export function latestReviews(reviews: z.infer<typeof ReviewSchema>[]): PullRequestReview[] {
  const verdicts = new Map<string, PullRequestReview["state"]>()
  for (const { user, state } of reviews) {
    if (!user) continue
    if (state === "APPROVED") verdicts.set(user.login, "approved")
    else if (state === "CHANGES_REQUESTED") verdicts.set(user.login, "changes_requested")
    else if (state === "DISMISSED") verdicts.delete(user.login)
  }
  return [...verdicts].map(([author, state]) => ({ author, state }))
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new GitHubAccessError("GitHub returned invalid pull request details.")
  return parsed.data
}

function mergeState(pull: z.output<typeof PullSchema>): PullRequestMergeState {
  if (pull.draft) return "draft"
  switch (pull.mergeable_state) {
    case "clean":
    case "has_hooks": return "ready"
    case "unstable": return "unstable"
    case "dirty": return "conflicts"
    case "behind": return "behind"
    // GitHub works this out in the background after a push.
    case "unknown": return "checking"
    default: return "blocked"
  }
}

type PullRequestGitHub = Pick<GitHubAccess, "apiRequest" | "linkedUserPermissions">

function reader(github: PullRequestGitHub, userId: string, repository: string) {
  return async (path: string, options: { headers?: Record<string, string>; method?: string; body?: string; mode?: "linked-user" } = {}) => {
    const response = await github.apiRequest(userId, `${repoPath(repository)}${path && `/${path}`}`, { repository, ...options })
    // A 401 from Moyai means signed out, so GitHub's must not pass through as one.
    if (response.status === 401) throw new GitHubAccessError("GitHub rejected your connection. Reconnect your GitHub account and try again.", 403)
    return readApiJson(response)
  }
}

/** What the repository allows, narrowed by the base branch's own rules, squash first. */
async function allowedMergeMethods(read: ReturnType<typeof reader>, baseBranch: string): Promise<PullRequestMergeMethod[]> {
  const [settings, rules] = await Promise.all([
    read("").then(value => parse(RepositorySchema, value)),
    // A branch rule missed here only means GitHub refuses the merge itself and says why.
    read(`rules/branches/${encodeURIComponent(baseBranch)}?per_page=100`).then(value => parse(BranchRulesSchema, value), () => []),
  ])
  const methods: [PullRequestMergeMethod, boolean][] = [
    ["squash", settings.allow_squash_merge], ["merge", settings.allow_merge_commit], ["rebase", settings.allow_rebase_merge],
  ]
  return methods.filter(([method, allowed]) => allowed
    && !(method === "merge" && rules.some(rule => rule.type === "required_linear_history"))
    && rules.every(rule => rule.type !== "pull_request" || (rule.parameters?.allowed_merge_methods?.includes(method) ?? true)),
  ).map(([method]) => method)
}

/** Everything the pull request panel shows, read with the user's own GitHub access. */
export async function pullRequestDetails(github: PullRequestGitHub, userId: string,
  { repository, number }: PullRequestRef): Promise<PullRequestDetails> {
  const read = reader(github, userId, repository)
  const pages = async <T>(path: string, schema: z.ZodType<T[], z.ZodTypeDef, unknown>, max: number, query = "") => {
    const items: T[] = []
    for (let page = 1; items.length < max; page++) {
      const next = parse(schema, await read(`${path}?${query}per_page=${PAGE}&page=${page}`))
      items.push(...next)
      if (next.length < PAGE) return { items, complete: true }
    }
    return { items, complete: false }
  }
  /** For verdicts, where a missing page could hide a failure behind a pass. */
  const every = async <T>(...args: Parameters<typeof pages<T>>) => {
    const { items, complete } = await pages(...args)
    if (!complete) throw new GitHubAccessError("GitHub returned too many results to read them all.")
    return items
  }
  // The rendered body carries signed links, so images in private repositories load.
  const pull = parse(PullSchema, await read(`pulls/${number}`, { headers: { accept: "application/vnd.github.full+json" } }))
  const [{ items: files }, checkResults, reviews, comments, mergeMethods, permissions] = await Promise.all([
    pages(`pulls/${number}/files`, FileSchema.array(), MAX_FILES),
    // Some repositories run more than one page of checks. A failure on a later page must still count.
    Promise.all([
      every(`commits/${pull.head.sha}/check-runs`, CheckRunsSchema, MAX_CHECKS),
      every(`commits/${pull.head.sha}/status`, StatusesSchema, MAX_CHECKS),
      pages("actions/runs", WorkflowRunsSchema, MAX_CHECKS, `head_sha=${pull.head.sha}&`).then(result => result.items, () => null),
    ]).then(([runs, statuses, workflows]) => ({ runs, statuses, workflows }), () => null),
    every(`pulls/${number}/reviews`, ReviewSchema.array(), MAX_REVIEWS).catch(() => null),
    every(`issues/${number}/comments`, CommentSchema.array(), MAX_COMMENTS).catch(() => null),
    // Neither is needed to read the pull request, so a failure only holds back merging.
    allowedMergeMethods(read, pull.base.ref).catch(() => null),
    github.linkedUserPermissions(userId, repository).catch(() => undefined),
  ])
  // All three are needed to know which bots looked, so a missing one leaves the answer unknown.
  const bots = checkResults && reviews && comments
    && reviewBots({ headSha: pull.head.sha, checkRuns: checkResults.runs, comments, reviews })
  return {
    provider: "GitHub",
    noun: "pull request",
    repository: pull.base.repo.full_name,
    number: pull.number,
    url: pull.html_url,
    title: pull.title,
    bodyHtml: pull.body_html ?? "",
    author: pull.user?.login ?? "ghost",
    state: pull.merged ? "merged" : pull.state,
    draft: pull.draft,
    branch: pull.head.ref,
    baseBranch: pull.base.ref,
    headSha: pull.head.sha,
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    files: files.map(file => ({
      path: file.filename,
      ...(file.previous_filename && { from: file.previous_filename }),
      status: fileStatus[file.status] ?? "modified",
      additions: file.additions, deletions: file.deletions, sha: file.sha,
      ...(file.patch !== undefined && { patch: file.patch }),
    })),
    // A bot's run moves to its own list. Without that list it stays here, so its failure still shows.
    checks: checkResults && latestChecks(bots ? checkResults.runs.filter(run => !isReviewBotCheck(run)) : checkResults.runs,
      checkResults.statuses, checkResults.workflows),
    bots,
    reviews: reviews && latestReviews(reviews),
    mergeState: mergeState(pull),
    mergeMethods,
    access: permissions === undefined ? "unavailable" : !permissions ? "not_connected" : permissions.push ? "write" : "read",
  }
}

/** Merge, close or reopen as the user's own linked account, never the GitHub App. */
export async function changePullRequest(github: PullRequestGitHub, userId: string, input: PullRequestAction): Promise<void> {
  const request = reader(github, userId, input.repository)
  const path = `pulls/${input.number}`
  if (input.action !== "merge") {
    await request(path, { method: "PATCH", mode: "linked-user", body: JSON.stringify({ state: input.action === "close" ? "closed" : "open" }) })
    return
  }
  // GitHub lets an administrator merge past branch rules without a warning, so check its verdict first.
  const pull = parse(PullSchema, await request(path, { mode: "linked-user" }))
  if (pull.state !== "open") throw new GitHubAccessError("This pull request is no longer open.", 409)
  if (pull.head.sha !== input.headSha) throw new GitHubAccessError("New commits were pushed since you opened this. Refresh and review them before merging.", 409)
  const state = mergeState(pull)
  if (state === "checking") throw new GitHubAccessError("GitHub is still checking whether this can merge. Try again in a moment.", 409)
  if (state !== "ready" && state !== "unstable") throw new GitHubAccessError("GitHub is blocking this merge. Refresh to see why.", 409)
  try {
    await request(`${path}/merge`, {
      method: "PUT", mode: "linked-user",
      body: JSON.stringify({ merge_method: input.method, sha: input.headSha, ...(input.commitTitle && input.method !== "rebase" && { commit_title: input.commitTitle }) }),
    })
  } catch (error) {
    if (error instanceof GitHubApiError && error.failureStatus === 409) {
      throw new GitHubAccessError("New commits were pushed since you opened this. Refresh and review them before merging.", 409)
    }
    throw error
  }
}
