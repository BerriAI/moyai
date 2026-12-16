import { z } from "zod"
import type { OpenSessionPullRequest, Session } from "@moyai/shared"
import type { SessionPullRequest, Store } from "../db/store.js"

export const GREPTILE_TRIGGER = "@greptileai"
export const BUGBOT_TRIGGER = "bugbot run"
const GREPTILE_AUTHOR = "greptile-apps[bot]"
const BUGBOT_AUTHOR = "cursor[bot]"
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"])
const DETAIL_CHAR_LIMIT = 4_000

export interface PullRequestDetails {
  state: "open" | "closed"
  mergeable: boolean | null
  mergeableState: string
  headSha: string
}

/** The GitHub operations the loop needs, implemented by GitHubAccess. */
export interface PullRequestGateway {
  sessionPullRequestDetails(userId: string, repository: string, prNumber: number): Promise<PullRequestDetails>
  commentOnSessionPullRequest(userId: string, repository: string, prNumber: number, body: string): Promise<void>
}

export interface SessionWaker {
  startTurn(params: {
    sessionId: string
    prompt: string
    operationKey: string
    userId: string
    teamId?: string | null
  }): Promise<unknown>
}

const prNumberSchema = z.number().int().positive()
const repositorySchema = z.object({ full_name: z.string().min(1) })
const actorSchema = z.object({ login: z.string().min(1) })

const PullRequestEvent = z.object({
  action: z.string(),
  repository: repositorySchema,
  pull_request: z.object({ number: prNumberSchema, head: z.object({ sha: z.string().min(1) }) }),
})

const CommentEvent = z.object({
  action: z.string(),
  repository: repositorySchema,
  sender: actorSchema.optional(),
  comment: z.object({ body: z.string().default(""), user: actorSchema }).optional(),
  review: z.object({ body: z.string().nullable().default(""), user: actorSchema, commit_id: z.string().optional() }).optional(),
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

/** Both reviewers announce a clean pass in prose; anything else counts as findings. */
export function isCleanReview(body: string): boolean {
  const counted = /(\d+)\s+(?:potential\s+)?(?:issues?|bugs?)\s+found/i.exec(body)
  if (counted) return Number(counted[1]) === 0
  if (/\bno\s+(?:potential\s+)?(?:issues?|bugs?)\s+found\b/i.test(body)) return true
  return /confidence(?:\s+score)?\s*[:=]?\s*5\s*\/\s*5/i.test(body)
}

function excerpt(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > DETAIL_CHAR_LIMIT ? `${trimmed.slice(0, DETAIL_CHAR_LIMIT)}…` : trimmed
}

/**
 * Keeps a session looping on its own pull requests: triggers Greptile and Cursor Bugbot
 * once per pushed commit, wakes the owning session on findings, review comments and
 * failing checks, and stops once both reviewers are clean on the same head commit.
 * Conflicted pull requests are left alone until their conflicts are cleared.
 */
export class PullRequestReviewLoop {
  constructor(
    private readonly store: Store,
    private readonly github: PullRequestGateway,
    private readonly sessions: SessionWaker,
    private readonly options: { appSlug?: string } = {},
  ) {}

  /** Record a pull request a session opened or updated, then trigger both reviewers once per commit. */
  async trackPullRequest(session: Session, input: OpenSessionPullRequest, url: string): Promise<void> {
    const prNumber = Number(/\/pull\/(\d+)$/.exec(url)?.[1])
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return
    const existing = await this.store.getSessionPullRequest(input.repository, prNumber)
    const headSha = input.commit
    const row = await this.store.upsertSessionPullRequest({
      repository: input.repository,
      prNumber,
      sessionId: session.id,
      branch: input.branch,
      headSha,
      greptileCleanSha: existing?.greptileCleanSha === headSha ? headSha : null,
      bugbotCleanSha: existing?.bugbotCleanSha === headSha ? headSha : null,
      lastTriggeredSha: existing?.lastTriggeredSha ?? null,
      status: existing?.greptileCleanSha === headSha && existing?.bugbotCleanSha === headSha ? "clean" : "open",
    })
    await this.triggerReviews(session.userId, row)
  }

  async handleWebhook(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean; woke?: boolean }> {
    switch (event) {
      case "pull_request":
        return this.onPullRequest(payload)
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

  private async triggerReviews(userId: string, row: SessionPullRequest): Promise<void> {
    if (row.status !== "open" || row.lastTriggeredSha === row.headSha) return
    if (await this.conflicted(userId, row)) return
    await this.github.commentOnSessionPullRequest(userId, row.repository, row.prNumber, GREPTILE_TRIGGER)
    await this.github.commentOnSessionPullRequest(userId, row.repository, row.prNumber, BUGBOT_TRIGGER)
    await this.store.updateSessionPullRequest(row.repository, row.prNumber, { lastTriggeredSha: row.headSha })
  }

  // An unreadable pull request also pauses the loop; the next push or event retries.
  private async conflicted(userId: string, row: SessionPullRequest): Promise<boolean> {
    const details = await this.github.sessionPullRequestDetails(userId, row.repository, row.prNumber).catch(() => null)
    return !details || details.mergeable === false || details.mergeableState === "dirty"
  }

  private async onPullRequest(payload: Record<string, unknown>): Promise<{ handled: boolean }> {
    const parsed = PullRequestEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, pull_request } = parsed.data
    const row = await this.store.getSessionPullRequest(repository.full_name, pull_request.number)
    if (!row) return { handled: false }
    if (action === "closed") {
      await this.store.updateSessionPullRequest(row.repository, row.prNumber, { status: "closed" })
      return { handled: true }
    }
    if (action === "synchronize" || action === "reopened") {
      const headSha = pull_request.head.sha
      await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
        headSha,
        status: "open",
        greptileCleanSha: row.greptileCleanSha === headSha ? row.greptileCleanSha : null,
        bugbotCleanSha: row.bugbotCleanSha === headSha ? row.bugbotCleanSha : null,
      })
      return { handled: true }
    }
    return { handled: false }
  }

  private async onComment(payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CommentEvent.safeParse(payload)
    if (!parsed.success || !["created", "submitted"].includes(parsed.data.action)) return { handled: false }
    const { repository, comment, review, issue, pull_request } = parsed.data
    const prNumber = pull_request?.number ?? (issue?.pull_request ? issue.number : undefined)
    if (prNumber === undefined) return { handled: false }
    const row = await this.store.getSessionPullRequest(repository.full_name, prNumber)
    if (!row || row.status !== "open") return { handled: false }
    const author = comment?.user.login ?? review?.user.login ?? parsed.data.sender?.login
    const body = comment?.body ?? review?.body ?? ""
    if (!author || !body?.trim()) return { handled: false }
    // Ignore our own app and the comments that trigger the reviewers.
    const trigger = body.trim().toLowerCase()
    if (trigger === GREPTILE_TRIGGER || trigger === BUGBOT_TRIGGER) return { handled: false }
    if (this.options.appSlug && author === `${this.options.appSlug}[bot]`) return { handled: false }
    // A review of an earlier commit is stale; verdicts always apply to the tracked head.
    if (review?.commit_id && review.commit_id !== row.headSha) return { handled: false }
    if (author === GREPTILE_AUTHOR || author === BUGBOT_AUTHOR) {
      const reviewer = author === GREPTILE_AUTHOR ? "Greptile" : "Cursor Bugbot"
      if (isCleanReview(body)) {
        await this.recordCleanReview(row, author === GREPTILE_AUTHOR ? "greptileCleanSha" : "bugbotCleanSha")
        return { handled: true, woke: false }
      }
      return { handled: true, woke: await this.wake(row, eventId, `${reviewer} reported findings:\n${excerpt(body)}`) }
    }
    return { handled: true, woke: await this.wake(row, eventId, `${author} commented:\n${excerpt(body)}`) }
  }

  private async recordCleanReview(row: SessionPullRequest, field: "greptileCleanSha" | "bugbotCleanSha"): Promise<void> {
    const next = { ...row, [field]: row.headSha }
    const clean = next.greptileCleanSha === next.headSha && next.bugbotCleanSha === next.headSha
    await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
      [field]: row.headSha,
      ...(clean ? { status: "clean" as const } : {}),
    })
  }

  private async onCheck(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CheckEvent.safeParse(payload)
    if (!parsed.success || parsed.data.action !== "completed") return { handled: false }
    const check = event === "check_run" ? parsed.data.check_run : parsed.data.check_suite
    if (!check?.conclusion || !FAILING_CONCLUSIONS.has(check.conclusion)) return { handled: false }
    const name = check.name ?? check.app?.name ?? event
    let woke = false
    for (const { number } of check.pull_requests) {
      const row = await this.store.getSessionPullRequest(parsed.data.repository.full_name, number)
      if (!row || row.status === "closed" || check.head_sha !== row.headSha) continue
      // A failing check on the head commit reopens a loop both reviewers had passed.
      if (row.status === "clean") await this.store.updateSessionPullRequest(row.repository, row.prNumber, { status: "open" })
      woke = await this.wake({ ...row, status: "open" }, eventId,
        `CI check "${name}" concluded ${check.conclusion} on commit ${check.head_sha}.`) || woke
    }
    return { handled: woke, woke }
  }

  private async wake(row: SessionPullRequest, eventId: string, detail: string): Promise<boolean> {
    if (row.status !== "open") return false
    const session = await this.store.getSession(row.sessionId)
    if (!session) return false
    if (await this.conflicted(session.userId, row)) return false
    const prompt = [
      `GitHub reported activity on your pull request ${row.repository}#${row.prNumber} (branch ${row.branch}, commit ${row.headSha}).`,
      detail,
      "Address what is actionable in the existing checkout: fix the findings, commit, and push the update through the Moyai pull request flow for this branch. Reply on the pull request instead when no change is needed.",
    ].join("\n\n")
    try {
      await this.sessions.startTurn({
        sessionId: session.id,
        userId: session.userId,
        teamId: session.teamId,
        prompt,
        operationKey: `pr-review:${row.prNumber}:${row.headSha}:${eventId}`,
      })
    } catch (error) {
      // A busy session already has a turn in flight; it sees the review state on its next push.
      if ((error as { statusCode?: number }).statusCode === 409) return false
      throw error
    }
    return true
  }
}
