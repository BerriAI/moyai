import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import type { OpenSessionPullRequest, Session } from "@moyai/shared"
import type { WatchEvent } from "./session-wakes.js"
import type { Store } from "../db/store.js"
import { GitHubAccessError } from "../github.js"

const DETAIL_CHAR_LIMIT = 4_000
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

export interface PullRequestDetails {
  state: "open" | "closed"
  mergeable: boolean | null
  mergeableState: string
  headSha: string
}

/** The minimal GitHub operations needed by webhook handling and session watches. */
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

function pullRequestNumberFromUrl(url: string): number | null {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url)
  if (!match) return null
  const num = Number.parseInt(match[1]!, 10)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function truncate(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > DETAIL_CHAR_LIMIT ? `${trimmed.slice(0, DETAIL_CHAR_LIMIT)}…` : trimmed
}

/**
 * Tracks pull requests opened by sessions and delivers generic GitHub webhook
 * events to explicitly registered session watches (no hardcoded reviewer loops).
 */
export class GitHubWebhookHandler {
  constructor(
    private readonly store: Store,
    private readonly github: PullRequestGateway,
    private readonly watches?: { notify(event: WatchEvent): Promise<Set<string>> },
  ) {}

  async trackPullRequest(session: Session, input: OpenSessionPullRequest, url: string): Promise<void> {
    const prNumber = pullRequestNumberFromUrl(url)
    if (!prNumber) return
    await this.store.upsertSessionPullRequest({
      repository: input.repository.toLowerCase(),
      prNumber,
      sessionId: session.id,
      branch: input.branch,
      headSha: input.commit,
      status: "open",
    })
  }

  async handleWebhook(event: string, payload: Record<string, unknown>, deliveryId: string): Promise<{ handled: boolean; woke?: boolean }> {
    if (event === "pull_request") return this.handlePullRequestEvent(payload, deliveryId)
    if (event === "issue_comment" || event === "pull_request_review" || event === "pull_request_review_comment") {
      return this.handleCommentEvent(event, payload, deliveryId)
    }
    if (event === "check_run" || event === "check_suite") return this.handleCheckEvent(event, payload, deliveryId)
    return { handled: false }
  }

  private async livePullRequest(userId: string, repo: string, number: number, closing: boolean) {
    // Failed deliveries require manual redelivery. Retry transient reads for
    // pushes and reopens. A signed close is sufficient if GitHub is unavailable.
    for (const delay of [250, 1_000, 0]) {
      try {
        return await this.github.sessionPullRequestDetails(userId, repo, number)
      } catch (error) {
        if (closing || (error instanceof GitHubAccessError && [401, 403, 404, 410].includes(error.statusCode))) return null
        if (!delay) throw error
        await sleep(delay)
      }
    }
  }

  private async handlePullRequestEvent(payload: Record<string, unknown>, deliveryId: string): Promise<{ handled: boolean }> {
    const parsed = PullRequestEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, pull_request: pr } = parsed.data
    const repo = repository.full_name.toLowerCase()
    if (action !== "closed" && action !== "reopened" && action !== "synchronize") return { handled: false }
    let row = await this.store.getSessionPullRequest(repo, pr.number)
    const merged = action === "closed" && pr.merged
    if (row && merged) {
      // A merge is final, even if the session no longer has GitHub access.
      await this.store.updateSessionPullRequest(repo, pr.number, { status: "merged", headSha: pr.head.sha })
    } else if (row) {
      // Revalidate out-of-order deliveries, including a close received after
      // a reopen. Retry if another delivery won the race during the lookup.
      const status = action === "closed" ? "closed" : "open"
      while (row) {
        if (row.status === "merged") return { handled: false }
        const session = await this.store.getSession(row.sessionId)
        const live = session && await this.livePullRequest(session.userId, repo, pr.number, status === "closed")
        if (status === "closed") {
          // A reopened PR invalidates a close. Moving its branch does not.
          if (live?.state === "open") return { handled: false }
        } else if (live?.state !== "open" || live.headSha !== pr.head.sha) {
          return { handled: false }
        }
        const headSha = live?.headSha ?? row.headSha
        if (await this.store.updateSessionPullRequest(repo, pr.number, { headSha, status }, row)) break
        row = await this.store.getSessionPullRequest(repo, pr.number)
      }
    }
    if (action === "closed") {
      const woke = (await this.watches?.notify({
        repository: repo,
        prNumber: pr.number,
        event: "closed",
        head: pr.head.sha,
        detail: pr.merged ? "Pull request merged" : "Pull request closed",
        deliveryId,
      }))?.size ?? 0
      return { handled: Boolean(row) || woke > 0 }
    }

    return { handled: Boolean(row) }
  }

  private async handleCommentEvent(event: string, payload: Record<string, unknown>, deliveryId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CommentEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, comment, review, issue, pull_request: pr } = parsed.data
    if (event === "issue_comment" && (action !== "created" || !issue?.pull_request)) return { handled: false }
    if (event === "pull_request_review_comment" && action !== "created") return { handled: false }
    if (event === "pull_request_review" && action !== "submitted") return { handled: false }

    const prNumber = pr?.number ?? issue?.number
    const author = (comment?.user.login ?? review?.user.login ?? "").toLowerCase()
    const association = (comment?.author_association ?? review?.author_association ?? "").toUpperCase()
    const body = (comment?.body ?? review?.body ?? "").trim()
    if (!prNumber || !author || !body) return { handled: false }
    if (!TRUSTED_ASSOCIATIONS.has(association)) return { handled: false }

    const appSlug = await this.github.appSlug().catch(() => null)
    if (appSlug && author === `${appSlug.toLowerCase()}[bot]`) return { handled: false }
    if (!await this.github.isRegisteredGitHubLogin(author)) return { handled: false }

    const repo = repository.full_name.toLowerCase()
    const woke = (await this.watches?.notify({
      repository: repo,
      prNumber,
      event: "pr_comment",
      head: comment?.commit_id ?? review?.commit_id,
      detail: `${author}: ${truncate(body)}`,
      deliveryId,
    }))?.size ?? 0
    return { handled: woke > 0, woke: woke > 0 }
  }

  private async handleCheckEvent(event: string, payload: Record<string, unknown>, deliveryId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CheckEvent.safeParse(payload)
    if (!parsed.success || parsed.data.action !== "completed") return { handled: false }
    const isSuite = event === "check_suite"
    const check = isSuite ? parsed.data.check_suite : parsed.data.check_run
    if (!check?.conclusion || (!isSuite && !check.name)) return { handled: false }

    const repo = parsed.data.repository.full_name.toLowerCase()
    const checkName = isSuite ? undefined : check.name
    const label = check.name ?? check.app?.name ?? (isSuite ? "CI" : "Check")
    const detail = `${label} concluded ${check.conclusion}`
    let woke = 0
    if (check.pull_requests.length) {
      for (const pr of check.pull_requests) {
        woke += (await this.watches?.notify({
          repository: repo,
          prNumber: pr.number,
          event: "ci_completed",
          head: check.head_sha,
          checkName,
          detail,
          deliveryId,
        }))?.size ?? 0
      }
    } else {
      woke += (await this.watches?.notify({
        repository: repo,
        event: "ci_completed",
        head: check.head_sha,
        checkName,
        detail,
        deliveryId,
      }))?.size ?? 0
    }
    return { handled: woke > 0, woke: woke > 0 }
  }
}
