import { z } from "zod"
import type { PullRequestAction, PullRequestCheck, PullRequestDetails, PullRequestFile, PullRequestMergeMethod, PullRequestMergeState } from "@moyai/shared"
import { GitHubAccessError as GitAccessError } from "../github.js"
import type { ChangeRef } from "./types.js"

const PAGE = 100
const MAX_FILES = 300
const MAX_PAGES = 10

/** What the merge request reader needs from the provider, so it stays testable without OAuth. */
export interface GitLabClient {
  origin: string
  api(path: string, token: string, init?: RequestInit): Promise<Response>
  apiError(status: number, detail?: string): Error
}

const MergeRequest = z.object({
  iid: z.number().int().positive(),
  title: z.string(),
  description: z.string().nullish(),
  state: z.string(),
  draft: z.boolean().default(false),
  author: z.object({ username: z.string() }).nullish(),
  source_branch: z.string(),
  target_branch: z.string(),
  sha: z.string().nullable(),
  web_url: z.string().url(),
  detailed_merge_status: z.string().optional(),
  merge_status: z.string().optional(),
  changes_count: z.string().nullish(),
})
type MergeRequest = z.infer<typeof MergeRequest>
const Diff = z.object({
  old_path: z.string(), new_path: z.string(), diff: z.string().default(""),
  new_file: z.boolean(), renamed_file: z.boolean(), deleted_file: z.boolean(),
  too_large: z.boolean().nullish(), collapsed: z.boolean().nullish(),
})
const Pipeline = z.object({ id: z.number().int(), sha: z.string(), status: z.string() })
const Job = z.object({ id: z.number().int(), name: z.string(), status: z.string(), web_url: z.string().nullish(), allow_failure: z.boolean().default(false) })
const Approvals = z.object({ approved_by: z.object({ user: z.object({ username: z.string() }) }).array().default([]) })
const Project = z.object({
  merge_method: z.string().default("merge"),
  squash_option: z.string().default("default_off"),
  permissions: z.object({
    project_access: z.object({ access_level: z.number() }).nullish(),
    group_access: z.object({ access_level: z.number() }).nullish(),
  }).nullish(),
})

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new GitAccessError("GitLab returned invalid merge request details.", 502, "invalid_gitlab_response")
  return parsed.data
}

/** GitLab's merge verdict in the panel's terms. Anything it holds back for a rule is "blocked". */
export function gitlabMergeState(mr: Pick<MergeRequest, "draft" | "detailed_merge_status" | "merge_status">): PullRequestMergeState {
  if (mr.draft) return "draft"
  const status = mr.detailed_merge_status ?? mr.merge_status ?? "unchecked"
  switch (status) {
    case "mergeable":
    case "can_be_merged": return "ready"
    case "conflict":
    case "cannot_be_merged": return "conflicts"
    case "need_rebase": return "behind"
    case "draft_status": return "draft"
    case "checking":
    case "unchecked":
    case "preparing":
    case "approvals_syncing":
    case "cannot_be_merged_recheck": return "checking"
    default: return "blocked"
  }
}

/** A job that may fail without blocking the pipeline counts as skipped, like a GitHub check that isn't required. */
export function jobState(job: Pick<z.infer<typeof Job>, "status" | "allow_failure">): PullRequestCheck["state"] {
  switch (job.status) {
    case "success": return "passed"
    case "failed": return job.allow_failure ? "skipped" : "failed"
    case "canceled": return "failed"
    case "skipped": return "skipped"
    // Without allow_failure the pipeline waits for someone to start it.
    case "manual": return job.allow_failure ? "skipped" : "pending"
    default: return "pending"
  }
}

/** GitLab gives no line counts per file, so read them off the hunks. */
export function diffCounts(diff: string) {
  let additions = 0
  let deletions = 0
  // Count only inside hunks: a changed line can itself start with "+++" or "---".
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (!inHunk) continue
    else if (line.startsWith("+")) additions++
    else if (line.startsWith("-")) deletions++
  }
  return { additions, deletions }
}

/**
 * GitLab renders links relative to itself and lazy-loads images through data-src.
 * Make both absolute so the panel can open links and show screenshots.
 */
export function absoluteGitLabHtml(html: string, origin: string) {
  return html
    .replace(/<img\b([^>]*?)\ssrc="data:[^"]*"([^>]*?)\sdata-src="([^"]+)"/g, '<img$1$2 src="$3"')
    .replace(/\b(src|href)="\/(?!\/)/g, `$1="${origin}/`)
}

const writable = (project: z.infer<typeof Project>) =>
  Math.max(project.permissions?.project_access?.access_level ?? 0, project.permissions?.group_access?.access_level ?? 0) >= 30

/** Squash first, as on GitHub. A fast-forward-only project merges like a rebase. */
function mergeMethods(project: z.infer<typeof Project>): PullRequestMergeMethod[] {
  const plain: PullRequestMergeMethod = project.merge_method === "merge" ? "merge" : "rebase"
  if (project.squash_option === "always") return ["squash"]
  if (project.squash_option === "never") return [plain]
  return ["squash", plain]
}

export async function gitlabMergeRequestDetails(client: GitLabClient, tokens: { read: string; user?: string }, key: string, ref: ChangeRef): Promise<PullRequestDetails> {
  const project = `/projects/${encodeURIComponent(ref.repo.path)}`
  const base = `${project}/merge_requests/${ref.number}`
  const get = async (path: string, token = tokens.read) => {
    const response = await client.api(path, token)
    if (!response.ok) throw client.apiError(response.status)
    return { data: await response.json() as unknown, next: response.headers.get("x-next-page") }
  }
  const mr = parse(MergeRequest, (await get(base)).data)
  if (mr.iid !== ref.number || !mr.sha) throw new GitAccessError("GitLab returned invalid merge request details.", 502, "invalid_gitlab_response")
  const headSha = mr.sha
  const readDiffs = async () => {
    const diffs: z.infer<typeof Diff>[] = []
    for (let page: string | null = "1", count = 0; page && count < MAX_PAGES && diffs.length < MAX_FILES; count++) {
      const result = await get(`${base}/diffs?per_page=${PAGE}&page=${page}`)
      diffs.push(...parse(Diff.array(), result.data))
      page = result.next
    }
    return diffs.slice(0, MAX_FILES)
  }
  const readChecks = async (): Promise<PullRequestCheck[]> => {
    // Newest first. A missing page could hide the head commit's pipeline, or a failed job behind a pass.
    const tooMany = () => new GitAccessError("GitLab returned too many results to read them all.", 502)
    let pipeline: z.infer<typeof Pipeline> | undefined
    for (let page: string | null = "1", count = 0; page && !pipeline; count++) {
      if (count >= MAX_PAGES) throw tooMany()
      const result = await get(`${base}/pipelines?per_page=${PAGE}&page=${page}`)
      pipeline = parse(Pipeline.array(), result.data).find(item => item.sha === headSha)
      page = result.next
    }
    if (!pipeline) return []
    const jobs: z.infer<typeof Job>[] = []
    for (let page: string | null = "1", count = 0; page; count++) {
      if (count >= MAX_PAGES) throw tooMany()
      const result = await get(`${project}/pipelines/${pipeline.id}/jobs?per_page=${PAGE}&page=${page}`)
      jobs.push(...parse(Job.array(), result.data))
      page = result.next
    }
    return jobs.map(job => ({ name: job.name, state: jobState(job), ...(job.web_url && { url: job.web_url }) }))
  }
  const render = async () => {
    if (!mr.description?.trim()) return ""
    const response = await client.api("/markdown", tokens.read, {
      method: "POST", body: JSON.stringify({ text: mr.description, gfm: true, project: ref.repo.path }),
    })
    if (!response.ok) throw client.apiError(response.status)
    return absoluteGitLabHtml(parse(z.object({ html: z.string() }), await response.json()).html, client.origin)
  }
  const [diffs, checks, approvals, settings, bodyHtml] = await Promise.all([
    readDiffs(),
    readChecks().catch(() => null),
    get(`${base}/approvals`).then(result => parse(Approvals, result.data), () => null),
    // Read as the user, so it also says whether they can merge.
    tokens.user ? get(project, tokens.user).then(result => parse(Project, result.data), () => undefined) : Promise.resolve(null),
    render().catch(() => ""),
  ])
  const files: PullRequestFile[] = diffs.map(diff => {
    const omitted = Boolean(diff.too_large || diff.collapsed)
    const patch = omitted || !diff.diff ? undefined : diff.diff
    return {
      path: diff.new_path,
      ...(diff.renamed_file && { from: diff.old_path }),
      status: diff.new_file ? "added" : diff.deleted_file ? "deleted" : diff.renamed_file ? "renamed" : "modified",
      ...omitted ? { additions: null, deletions: null } : diffCounts(diff.diff),
      // GitLab gives no blob per file. A viewed mark keys on the patch, or on the commit when there is none.
      sha: patch === undefined ? headSha : null,
      ...(patch !== undefined && { patch }),
    }
  })
  const changed = Number.parseInt(mr.changes_count ?? "", 10)
  // "1000+" parses to 1000, which still says some files are only on GitLab.
  const changedFiles = Number.isFinite(changed) ? Math.max(changed, files.length) : files.length
  const total = (key: "additions" | "deletions") => changedFiles > files.length ? null
    : files.reduce<number | null>((sum, file) => sum === null || file[key] === null ? null : sum + file[key], 0)
  return {
    provider: "GitLab",
    noun: "merge request",
    repository: key,
    number: mr.iid,
    url: mr.web_url,
    title: mr.title,
    bodyHtml,
    author: mr.author?.username ?? "ghost",
    state: mr.state === "merged" ? "merged" : mr.state === "opened" ? "open" : "closed",
    draft: mr.draft,
    branch: mr.source_branch,
    baseBranch: mr.target_branch,
    headSha,
    additions: total("additions"),
    deletions: total("deletions"),
    changedFiles,
    files,
    checks,
    // Review bots report on GitHub. None are recognized on GitLab yet, so none are listed.
    bots: [],
    reviews: approvals && approvals.approved_by.map(({ user }) => ({ author: user.username, state: "approved" as const })),
    mergeState: gitlabMergeState(mr),
    mergeMethods: settings ? mergeMethods(settings) : null,
    access: settings === null ? "not_connected" : settings === undefined ? "unavailable" : writable(settings) ? "write" : "read",
  }
}

/** Merge, close or reopen with the user's own GitLab token. */
export async function changeGitLabMergeRequest(client: GitLabClient, token: string, ref: ChangeRef, input: PullRequestAction): Promise<void> {
  const base = `/projects/${encodeURIComponent(ref.repo.path)}/merge_requests/${ref.number}`
  const send = (path: string, method: string, body: unknown) => client.api(path, token, { method, body: JSON.stringify(body) })
  if (input.action !== "merge") {
    const response = await send(base, "PUT", { state_event: input.action })
    if (!response.ok) throw client.apiError(response.status)
    return
  }
  // Check GitLab's verdict first, as for GitHub, so a maintainer never merges past a rule by accident.
  const current = await client.api(base, token)
  if (!current.ok) throw client.apiError(current.status)
  const mr = parse(MergeRequest, await current.json())
  if (mr.state !== "opened") throw new GitAccessError("This merge request is no longer open.", 409)
  if (mr.sha !== input.headSha) throw new GitAccessError("New commits were pushed since you opened this. Refresh and review them before merging.", 409)
  const state = gitlabMergeState(mr)
  if (state === "checking") throw new GitAccessError("GitLab is still checking whether this can merge. Try again in a moment.", 409)
  if (state !== "ready") throw new GitAccessError("GitLab is blocking this merge. Refresh to see why.", 409)
  const title = input.commitTitle && input.method !== "rebase" ? input.commitTitle : undefined
  const response = await send(`${base}/merge`, "PUT", {
    sha: input.headSha, squash: input.method === "squash",
    ...(title && (input.method === "squash" ? { squash_commit_message: title } : { merge_commit_message: title })),
  })
  if (response.status === 409) throw new GitAccessError("New commits were pushed since you opened this. Refresh and review them before merging.", 409)
  if (response.status === 405 || response.status === 406 || response.status === 422) throw new GitAccessError("GitLab refused the merge. Refresh to see why.", 409)
  if (!response.ok) throw client.apiError(response.status)
}
