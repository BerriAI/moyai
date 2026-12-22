import type { PullRequestCheck, PullRequestDetails, PullRequestFile, PullRequestRef, PullRequestReview } from "@moyai/shared"
import { z } from "zod"
import { GitHubAccessError, type GitHubAccess } from "./github.js"
import { readApiJson, repoPath } from "./routes/github-tools.js"

const PAGE = 100
const MAX_FILES = 300
const MAX_REVIEWS = 1_000
const MAX_CHECKS = 1_000

const PullSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  body_html: z.string().nullish(),
  user: z.object({ login: z.string() }).nullable(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  draft: z.boolean().default(false),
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
  }).array(),
}).transform(page => page.check_runs)
const StatusesSchema = z.object({
  statuses: z.object({ context: z.string(), state: z.string(), target_url: z.string().nullish() }).array(),
}).transform(page => page.statuses)

/** One entry per check. A rerun replaces the run it superseded, which GitHub still returns. */
export function latestChecks(checkRuns: z.output<typeof CheckRunsSchema>, statuses: z.output<typeof StatusesSchema>): PullRequestCheck[] {
  const runs = new Map<string, typeof checkRuns[number]>()
  for (const run of checkRuns) {
    const previous = runs.get(run.name)
    // Run IDs increase, while a queued rerun may not have a start time yet.
    if (!previous || run.id > previous.id) runs.set(run.name, run)
  }
  return [
    ...[...runs.values()].map(run => ({
      name: run.name, state: checkState(run.status, run.conclusion), ...(run.html_url && { url: run.html_url }),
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

/** Everything the pull request panel shows, read with the user's own GitHub access. */
export async function pullRequestDetails(github: Pick<GitHubAccess, "apiRequest">, userId: string,
  { repository, number }: PullRequestRef): Promise<PullRequestDetails> {
  const base = repoPath(repository)
  const read = async (path: string, headers?: Record<string, string>) => {
    const response = await github.apiRequest(userId, `${base}/${path}`, { repository, headers })
    // A 401 from Moyai means signed out, so GitHub's must not pass through as one.
    if (response.status === 401) throw new GitHubAccessError("GitHub rejected your connection. Reconnect your GitHub account and try again.", 403)
    return readApiJson(response)
  }
  const pages = async <T>(path: string, schema: z.ZodType<T[], z.ZodTypeDef, unknown>, max: number) => {
    const items: T[] = []
    for (let page = 1; items.length < max; page++) {
      const next = parse(schema, await read(`${path}?per_page=${PAGE}&page=${page}`))
      items.push(...next)
      if (next.length < PAGE) break
    }
    return items
  }
  // The rendered body carries signed links, so images in private repositories load.
  const pull = parse(PullSchema, await read(`pulls/${number}`, { accept: "application/vnd.github.full+json" }))
  const [files, checks, reviews] = await Promise.all([
    pages(`pulls/${number}/files`, FileSchema.array(), MAX_FILES),
    // Some repositories run more than one page of checks. A failure on a later page must still count.
    Promise.all([
      pages(`commits/${pull.head.sha}/check-runs`, CheckRunsSchema, MAX_CHECKS),
      pages(`commits/${pull.head.sha}/status`, StatusesSchema, MAX_CHECKS),
    ]).then(([runs, statuses]) => latestChecks(runs, statuses), () => null),
    pages(`pulls/${number}/reviews`, ReviewSchema.array(), MAX_REVIEWS).then(latestReviews, () => null),
  ])
  return {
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
    checks, reviews,
  }
}
