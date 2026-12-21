import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import type { OpenSessionPullRequest, Session } from "@moyai/shared"
import type { WatchEvent } from "./session-wakes.js"
import type { SessionPullRequest, Store } from "../db/store.js"

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
const DETAIL_CHAR_LIMIT = 4_000
// GitHub only redelivers webhooks on request, so transient failures retry in-process first.
const RETRY_DELAYS_MS = [250, 1_000]

export interface PullRequestDetails {
  state: "open" | "closed"
  mergeable: boolean | null
  mergeableState: string
  headSha: string
}

/** GitHub operations used by PR tracking and explicit watches. */
export interface PullRequestGateway {
  appSlug(): Promise<string | null>
  isRegisteredGitHubLogin(login: string): Promise<boolean>
  sessionPullRequestDetails(userId: string, repository: string, prNumber: number): Promise<PullRequestDetails>
}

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

function excerpt(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > DETAIL_CHAR_LIMIT ? `${trimmed.slice(0, DETAIL_CHAR_LIMIT)}…` : trimmed
}

/** Track session PRs and forward GitHub events to explicit watches. */
export class PullRequestEvents {
  constructor(
    private readonly store: Store,
    private readonly github: PullRequestGateway,
    private readonly options: {
      retryDelaysMs?: readonly number[]
      notify?: (event: WatchEvent) => Promise<Set<string>>
      /** Runs once per tracked PR, after the delivery that first records its merge. */
      onMerged?: (pr: SessionPullRequest) => Promise<void>
    } = {},
  ) {}

  private async withRetries<T>(operation: () => Promise<T>): Promise<T> {
    for (const delay of this.options.retryDelaysMs ?? RETRY_DELAYS_MS) {
      try {
        return await operation()
      } catch {
        await sleep(delay)
      }
    }
    return operation()
  }

  async trackPullRequest(session: Session, input: OpenSessionPullRequest, url: string): Promise<void> {
    const prNumber = Number(/\/pull\/(\d+)$/.exec(url)?.[1])
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return
    await this.store.upsertSessionPullRequest({
      repository: input.repository,
      prNumber,
      sessionId: session.id,
      branch: input.branch,
      headSha: input.commit,
      status: "open",
    })
  }

  async handleWebhook(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean }> {
    switch (event) {
      case "pull_request":
        return this.onPullRequest(payload, eventId)
      case "pull_request_review":
      case "pull_request_review_comment":
      case "issue_comment":
        return this.onComment(payload, eventId)
      case "check_suite":
      case "check_run":
        return this.onCheck(event, payload, eventId)
      default:
        return { handled: false }
    }
  }

  private async onPullRequest(payload: Record<string, unknown>, deliveryId: string): Promise<{ handled: boolean }> {
    const parsed = PullRequestEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, pull_request } = parsed.data
    let row = await this.store.getSessionPullRequest(repository.full_name, pull_request.number)
    if (action === "closed") {
      // A merge is final. A delayed ordinary close may already have been superseded
      // by a reopen. Keep its verification due until the watch worker can reach GitHub.
      if (pull_request.merged) {
        while (row && row.status !== "merged") {
          // Only the delivery that wins the transition announces the merge.
          const merged = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
            status: "merged", headSha: pull_request.head.sha, closeCheckAt: null,
          }, row)
          if (merged) {
            await this.options.onMerged?.(merged).catch(() => {})
            row = merged
          } else row = await this.store.getSessionPullRequest(repository.full_name, pull_request.number)
        }
      } else {
        while (row && row.status !== "merged") {
          const queued = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
            closeCheckAt: new Date().toISOString(),
          }, row)
          if (queued) return { handled: true }
          row = await this.store.getSessionPullRequest(repository.full_name, pull_request.number)
        }
      }
      // A PR opened outside Moyai can have watches but no tracking row.
      const watching = await this.options.notify?.({
        event: pull_request.merged || row?.status === "merged" ? "closed" : "verify_closed",
        repository: repository.full_name, prNumber: pull_request.number, detail: "", deliveryId,
      })
      return { handled: !!row || !!watching?.size }
    }
    if (!row) return { handled: false }
    if (action === "synchronize" || action === "reopened") {
      const headSha = pull_request.head.sha
      for (let current: SessionPullRequest | null = row; current && current.status !== "merged";
        current = await this.store.getSessionPullRequest(row.repository, row.prNumber)) {
        const session = await this.store.getSession(current.sessionId)
        if (!session) return { handled: false }
        const details = await this.withRetries(() =>
          this.github.sessionPullRequestDetails(session.userId, row.repository, row.prNumber))
        if (details.state !== "open" || details.headSha !== headSha) return { handled: false }
        const updated = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
          headSha, status: headSha === current.headSha && current.status === "clean" ? "clean" : "open", closeCheckAt: null,
        }, current)
        if (!updated) continue
        return { handled: true }
      }
    }
    return { handled: false }
  }

  private async onComment(payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean }> {
    const parsed = CommentEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, comment, review, issue, pull_request } = parsed.data
    if (!["created", "submitted"].includes(action)) return { handled: false }
    const prNumber = pull_request?.number ?? (issue?.pull_request ? issue.number : undefined)
    if (prNumber === undefined) return { handled: false }
    const author = comment?.user.login ?? review?.user.login ?? parsed.data.sender?.login
    const body = comment?.body ?? review?.body ?? ""
    if (!author || !body?.trim()) return { handled: false }
    const commitId = comment?.commit_id ?? review?.commit_id
    const association = comment?.author_association ?? review?.author_association
    if (!TRUSTED_ASSOCIATIONS.has(association ?? "")) return { handled: false }
    const appSlug = await this.github.appSlug().catch(() => null)
    if (appSlug && author === `${appSlug}[bot]`) return { handled: false }
    if (!await this.github.isRegisteredGitHubLogin(author)) return { handled: false }
    const detail = `${author} commented:\n${excerpt(body)}`
    const watching = await this.options.notify?.({
      event: "pr_comment", repository: repository.full_name, prNumber, head: commitId, detail, deliveryId: eventId,
    })
    return { handled: !!watching?.size }
  }

  private async onCheck(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean }> {
    const parsed = CheckEvent.safeParse(payload)
    if (!parsed.success || parsed.data.action !== "completed") return { handled: false }
    const check = event === "check_run" ? parsed.data.check_run : parsed.data.check_suite
    if (!check?.conclusion) return { handled: false }
    const name = check.name ?? check.app?.name ?? event
    let watched = false
    const detail = `CI check "${name}" concluded ${check.conclusion} on commit ${check.head_sha}.`
    const numbers = check.pull_requests.length ? check.pull_requests.map(pr => pr.number) : [undefined]
    for (const number of numbers) {
      const watching = event === "check_run" && !check.name ? undefined : await this.options.notify?.({
        event: "ci_completed", repository: parsed.data.repository.full_name, prNumber: number,
        checkName: event === "check_run" ? check.name : undefined, head: check.head_sha, detail, deliveryId: eventId,
      })
      if (watching?.size) watched = true
    }
    return { handled: watched }
  }
}
