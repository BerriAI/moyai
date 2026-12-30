import { createHmac } from "node:crypto"
import { z } from "zod"
import type { GitHubAccess } from "../github.js"
import { changePullRequest, pullRequestDetails } from "../github-pull-request.js"
import { equalSecret } from "./secret.js"
import type {
  ChangeFacet, ChangeRef, CredentialFacet, GitEvent, GitProvider, RepoRef, RepositoryFacet, WebhookFacet, WebhookHeaders,
} from "./types.js"

const HOST = "github.com"
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

const prNumberSchema = z.number().int().positive()
const repositorySchema = z.object({ full_name: z.string().min(1) })
const actorSchema = z.object({ login: z.string().min(1) })

const PullRequestEvent = z.object({
  action: z.string(),
  repository: repositorySchema,
  pull_request: z.object({
    number: prNumberSchema,
    head: z.object({ sha: z.string().min(1) }),
    merged: z.boolean().optional(),
  }),
})

const CommentEvent = z.object({
  action: z.string(),
  repository: repositorySchema,
  sender: actorSchema.optional(),
  comment: z.object({
    body: z.string().default(""),
    user: actorSchema,
    author_association: z.string().optional(),
    commit_id: z.string().optional(),
  }).optional(),
  review: z.object({
    body: z.string().nullable().default(""),
    user: actorSchema,
    author_association: z.string().optional(),
    commit_id: z.string().optional(),
  }).optional(),
  issue: z.object({ number: prNumberSchema, pull_request: z.object({}).passthrough().optional() }).optional(),
  pull_request: z.object({ number: prNumberSchema }).optional(),
})

const checkSchema = z.object({
  head_sha: z.string().min(1),
  conclusion: z.string().nullable().default(null),
  name: z.string().optional(),
  app: z.object({ name: z.string() }).nullable().optional(),
  pull_requests: z.array(z.object({ number: prNumberSchema })).default([]),
})

const CheckEvent = z.object({
  action: z.string(),
  repository: repositorySchema,
  check_run: checkSchema.optional(),
  check_suite: checkSchema.optional(),
})

const header = (headers: WebhookHeaders, name: string) => {
  const value = headers[name]
  return typeof value === "string" && value ? value : undefined
}

export const githubRepo = (path: string): RepoRef => ({ provider: "github", host: HOST, path })

function normalizePullRequest(payload: Record<string, unknown>): GitEvent[] {
  const parsed = PullRequestEvent.safeParse(payload)
  if (!parsed.success) return []
  const { action, repository, pull_request } = parsed.data
  const ref = { repo: githubRepo(repository.full_name), number: pull_request.number }
  if (action === "closed") return [{ type: "change.closed", ref, headSha: pull_request.head.sha, merged: !!pull_request.merged }]
  if (action === "synchronize" || action === "reopened") {
    return [{ type: "change.updated", ref, headSha: pull_request.head.sha, action }]
  }
  return []
}

function normalizeComment(payload: Record<string, unknown>): GitEvent[] {
  const parsed = CommentEvent.safeParse(payload)
  if (!parsed.success) return []
  const { action, repository, comment, review, issue, pull_request } = parsed.data
  if (!["created", "submitted"].includes(action)) return []
  const number = pull_request?.number ?? (issue?.pull_request ? issue.number : undefined)
  if (number === undefined) return []
  const author = comment?.user.login ?? review?.user.login ?? parsed.data.sender?.login
  const body = comment?.body ?? review?.body ?? ""
  if (!author || !body?.trim()) return []
  const association = comment?.author_association ?? review?.author_association
  return [{
    type: "change.comment", ref: { repo: githubRepo(repository.full_name), number }, author, body,
    commitSha: comment?.commit_id ?? review?.commit_id, trusted: TRUSTED_ASSOCIATIONS.has(association ?? ""),
  }]
}

function normalizeCheck(event: "check_run" | "check_suite", payload: Record<string, unknown>): GitEvent[] {
  const parsed = CheckEvent.safeParse(payload)
  if (!parsed.success || parsed.data.action !== "completed") return []
  const check = event === "check_run" ? parsed.data.check_run : parsed.data.check_suite
  if (!check?.conclusion) return []
  // An unnamed check run cannot match a per-check watch, and its suite reports the overall result.
  if (event === "check_run" && !check.name) return []
  return [{
    type: "checks.completed", repo: githubRepo(parsed.data.repository.full_name), headSha: check.head_sha,
    conclusion: check.conclusion, name: check.name ?? check.app?.name ?? event,
    checkName: event === "check_run" ? check.name : undefined, changes: check.pull_requests.map(pr => pr.number),
  }]
}

/** GitHub webhook translation. Stateless, so routes and tests can use it without a provider instance. */
export const githubWebhooks: WebhookFacet = {
  path: "/hooks/github",
  verify(headers, rawBody, secret) {
    const signature = headers["x-hub-signature-256"]
    if (!rawBody || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false
    return equalSecret(signature, `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`)
  },
  eventName: headers => header(headers, "x-github-event"),
  deliveryId: headers => headers["x-github-delivery"] === undefined ? undefined : String(headers["x-github-delivery"]),
  normalize(event, payload) {
    switch (event) {
      case "pull_request":
        return normalizePullRequest(payload)
      case "pull_request_review":
      case "pull_request_review_comment":
      case "issue_comment":
        return normalizeComment(payload)
      case "check_suite":
      case "check_run":
        return normalizeCheck(event, payload)
      default:
        return []
    }
  },
}

/** GitHub as a git provider: a thin adapter over GitHubAccess. */
export class GitHubProvider implements GitProvider {
  readonly id = "github" as const
  readonly label = "GitHub"
  readonly changeNoun = "pull request"
  readonly credentials: CredentialFacet
  readonly repositories: RepositoryFacet
  readonly changes: ChangeFacet
  readonly webhooks = githubWebhooks

  async host() { return HOST }

  constructor(readonly access: GitHubAccess) {
    this.credentials = {
      readToken: (userId, repo) => access.gitReadAccess(userId, repo.path),
      writeToken: (userId, repo, branch, mode) => access.gitWriteAccess(userId, repo.path, branch, mode),
      botLogin: async () => {
        const slug = await access.appSlug()
        return slug ? `${slug}[bot]` : null
      },
    }
    this.repositories = {
      catalog: userId => access.repositoryCatalog(userId),
      isRegisteredLogin: login => access.isRegisteredGitHubLogin(login),
    }
    this.changes = {
      details: (userId, ref) => access.sessionPullRequestDetails(userId, ref.repo.path, ref.number),
      forBranch: (userId, repo, branch) => access.sessionPullRequestStatus(userId, repo.path, branch),
      open: (userId, input, push, assertActive, mode) => access.openSessionPullRequest(userId, input, push, assertActive, mode),
      urlToRef: githubChangeRef,
      review: (userId, ref) => pullRequestDetails(access, userId, { repository: ref.repo.path, number: ref.number }),
      change: (userId, ref, action) => changePullRequest(access, userId, { ...action, repository: ref.repo.path, number: ref.number }),
    }
  }

  webhookSecret() { return this.access.connections.webhookSecret() }
  parseRepo(path: string) {
    const name = /^[A-Za-z0-9-]+\/([A-Za-z0-9._-]+)$/.exec(path)?.[1]
    return name && name !== "." && !name.includes("..") ? githubRepo(path) : undefined
  }
  gitRemote(repo: RepoRef) { return { origin: `https://${HOST}`, path: `/${repo.path}.git`, username: "x-access-token" } }
}

export function githubChangeRef(url: string): ChangeRef | undefined {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url)
  const number = Number(match?.[2])
  return match && Number.isSafeInteger(number) && number > 0 ? { repo: githubRepo(match[1]!), number } : undefined
}
