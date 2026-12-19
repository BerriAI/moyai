import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import type { OpenSessionPullRequest, Session } from "@moyai/shared"
import type { WatchEvent } from "./session-wakes.js"
import type { PullRequestReviewer, SessionPullRequest, Store } from "../db/store.js"

export const GREPTILE_TRIGGER = "@greptileai"
export const BUGBOT_TRIGGER = "bugbot run"
/** Operation keys of turns the review loop starts; their prompts carry untrusted PR text. */
export const prReviewWakePrefix = "pr-review:"
const GREPTILE_AUTHOR = "greptile-apps[bot]"
const BUGBOT_AUTHOR = "cursor[bot]"
// Repository collaborators may steer the owning session; outside commenters may not.
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"])
const DETAIL_CHAR_LIMIT = 4_000
// GitHub only redelivers webhooks on request, so transient failures retry in-process first.
const RETRY_DELAYS_MS = [250, 1_000]
const IDLE_POLL_MS = 2_000
const CONFLICT_POLL_MS = 30_000
const TRIGGER_LEASE_MS = 60_000

export interface PullRequestDetails {
  state: "open" | "closed"
  mergeable: boolean | null
  mergeableState: string
  headSha: string
}

/** The GitHub operations the loop needs, implemented by GitHubAccess. */
export interface PullRequestGateway {
  appSlug(): Promise<string | null>
  sessionPullRequestDetails(userId: string, repository: string, prNumber: number): Promise<PullRequestDetails>
  commentOnSessionPullRequest(userId: string, repository: string, prNumber: number, body: string): Promise<void>
  latestSessionPullRequestTrigger(userId: string, repository: string, prNumber: number, body: string): Promise<number>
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
  pull_request: z.object({
    number: prNumberSchema,
    head: z.object({ sha: z.string().min(1) }),
    merged: z.boolean().optional(),
  }),
})

const isTerminalPullRequestStatus = (status: SessionPullRequest["status"]) =>
  status === "closed" || status === "merged"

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

/**
 * Both reviewers announce a clean pass in prose; anything else counts as findings.
 * Scans whitespace-split tokens so adversarial comment bodies cannot cause regex backtracking.
 */
export function isCleanReview(body: string): boolean {
  const words = body.toLowerCase().split(/[^0-9a-z/]+/)
  const isIssue = (word: string) => ["issue", "issues", "bug", "bugs"].includes(word)
  let confident = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === "found") {
      const count = isIssue(words[i - 1]) ?
        words[words[i - 2] === "potential" ? i - 3 : i - 2] :
        isIssue(words[words[i + 2] === "potential" ? i + 3 : i + 2]) ? words[i + 1] : undefined
      if (count === "no" || count === "0") confident = true
      else if (count && /^[0-9]+$/.test(count)) return false
    }
    if (word === "confidence") {
      const score = words[i + 1] === "score" ? i + 2 : i + 1
      if (words[score] === "5/5" || (words[score] === "5" && words[score + 1] === "/" && words[score + 2] === "5")) {
        confident = true
      }
    }
  }
  return confident
}

const isHex = (code: number) => (code >= 48 && code <= 57) || (code >= 97 && code <= 102)

// Reviewer summaries link the commit they reviewed, e.g. …/commit/<sha> or "for commit <sha>".
// A single character scan accepts 40-to-64 hex digit hashes without regex backtracking.
function reviewedSha(body: string, headSha: string): string | null {
  const text = body.toLowerCase()
  const explicit = /(?:last reviewed|reviewed) commit:[ \t]*(?:\[[^\n]{0,512}?\]\(https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/commit\/|\x60)?([a-f0-9]{40,64})(?![a-f0-9])/.exec(text)
  if (explicit) return explicit[1]
  let other: string | null = null
  for (let at = text.indexOf("commit"); at !== -1; at = text.indexOf("commit", at + 6)) {
    const separator = at + 6
    if (text[separator] !== "/" && text[separator] !== " ") continue
    let end = separator + 1
    while (end < text.length && isHex(text.charCodeAt(end))) end++
    const length = end - separator - 1
    if (length >= 40 && length <= 64) {
      const sha = text.slice(separator + 1, end)
      if (sha === headSha) return sha
      other ??= sha
    }
  }
  return other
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
  /** Pull requests with a live wake watcher, keyed by lowercased `repository#prNumber`. */
  private readonly watchers = new Set<string>()

  /** Watcher keys asked to restart while their watcher was still running. */
  private readonly pendingWatcherRechecks = new Set<string>()
  private readonly triggerWatchers = new Set<string>()
  private readonly pendingTriggerRechecks = new Set<string>()

  constructor(
    private readonly store: Store,
    private readonly github: PullRequestGateway,
    private readonly sessions: SessionWaker,
    private readonly options: {
      retryDelaysMs?: readonly number[]; idlePollMs?: number; conflictPollMs?: number; triggerLeaseMs?: number
      notify?: (event: WatchEvent) => Promise<Set<string>>
      /** Reviewers to request on each push. Defaults to both; an empty list disables automatic triggers. */
      reviewers?: readonly PullRequestReviewer[]
    } = {},
  ) {}

  // Bounded retries for transient failures (busy sessions, flaky GitHub reads). The last
  // error still propagates, failing the delivery so its claim is released for a redelivery.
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
      greptileTriggeredSha: existing && existing.headSha === headSha ? existing.greptileTriggeredSha : null,
      bugbotTriggeredSha: existing && existing.headSha === headSha ? existing.bugbotTriggeredSha : null,
      pendingPrompt: existing && existing.headSha === headSha ? existing.pendingPrompt : null,
      pendingOperationKey: existing && existing.headSha === headSha ? existing.pendingOperationKey : null,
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
    try {
      await this.postPendingTriggers(userId, row)
    } catch (error) {
      if (!this.triggerWatchers.has(`${row.repository.toLowerCase()}#${row.prNumber}`)) {
        void this.watchPendingTriggers(row.repository, row.prNumber).catch(() => {})
      }
      throw error
    }
  }

  private async postPendingTriggers(userId: string, row: SessionPullRequest): Promise<void> {
    if (row.status !== "open") return
    const pending: PullRequestReviewer[] = (this.options.reviewers ?? ["greptile", "bugbot"])
      .filter(reviewer => (reviewer === "greptile" ? row.greptileTriggeredSha : row.bugbotTriggeredSha) !== row.headSha)
    if (!pending.length) return
    const details = await this.withRetries(() =>
      this.github.sessionPullRequestDetails(userId, row.repository, row.prNumber))
    if (details.state !== "open" || details.headSha !== row.headSha) return
    if (details.mergeable !== true || details.mergeableState === "dirty" || details.mergeableState === "unknown") {
      // A base-branch update can clear a conflict without a new push; keep watching so
      // skipped reviewer requests fire automatically once mergeability clears.
      void this.watchPendingTriggers(row.repository, row.prNumber).catch(() => {})
      return
    }
    for (const reviewer of pending) {
      const prior = reviewer === "greptile" ? row.greptileTriggeredSha : row.bugbotTriggeredSha
      const [expires, previousWatermark] = prior?.split(":") ?? []
      if (Number(expires) > Date.now()) return
      const owner = randomUUID()
      const leaseMs = this.options.triggerLeaseMs ?? TRIGGER_LEASE_MS
      const lease = `${Date.now() + leaseMs}:${previousWatermark ?? ""}:${owner}`
      const exchange = (expected: string | null, next: string | null) =>
        this.store.compareAndSetPullRequestTrigger(row.repository, row.prNumber, row.headSha, reviewer, expected, next)
      if (!await exchange(prior, lease)) return
      let owned = lease
      try {
        const body = reviewer === "greptile" ? GREPTILE_TRIGGER : BUGBOT_TRIGGER
        const latest = await this.github.latestSessionPullRequestTrigger(userId, row.repository, row.prNumber, body)
        // Keep the bot command exact; after an uncertain POST, reconcile against its saved pre-POST watermark.
        if (!previousWatermark || latest <= Number(previousWatermark)) {
          const renewed = `${Date.now() + leaseMs}:${latest}:${owner}`
          if (!await exchange(lease, renewed)) return
          owned = renewed
          await this.github.commentOnSessionPullRequest(userId, row.repository, row.prNumber, body)
          if (!await exchange(renewed, row.headSha)) return
        } else if (!await exchange(lease, row.headSha)) return
      } catch (error) {
        if ((error as { commentRejected?: boolean }).commentRejected) {
          await exchange(owned, null).catch(() => {})
        }
        throw error
      }
    }
  }

  // Errors propagate so a persistent GitHub failure fails the delivery and is retried.
  private async canWake(userId: string, row: SessionPullRequest): Promise<boolean> {
    const details = await this.withRetries(() =>
      this.github.sessionPullRequestDetails(userId, row.repository, row.prNumber))
    if (details.state !== "open" || details.headSha !== row.headSha ||
        details.mergeable === false || details.mergeableState === "dirty") return false
    const current = await this.store.getSessionPullRequest(row.repository, row.prNumber)
    return current?.headSha === row.headSha && current.status === "open"
  }

  private async onPullRequest(payload: Record<string, unknown>): Promise<{ handled: boolean }> {
    const parsed = PullRequestEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, pull_request } = parsed.data
    if (action === "closed") await this.options.notify?.({
      event: "closed", repository: repository.full_name, prNumber: pull_request.number, detail: "", deliveryId: "",
    })
    const row = await this.store.getSessionPullRequest(repository.full_name, pull_request.number)
    if (!row) return { handled: false }
    if (action === "closed") {
      await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
        status: pull_request.merged ? "merged" : "closed", pendingPrompt: null, pendingOperationKey: null,
      })
      return { handled: true }
    }
    if (action === "synchronize" || action === "reopened") {
      const headSha = pull_request.head.sha
      for (let current: SessionPullRequest | null = row; current;
        current = await this.store.getSessionPullRequest(row.repository, row.prNumber)) {
        const session = await this.store.getSession(current.sessionId)
        if (!session) return { handled: false }
        const details = await this.withRetries(() =>
          this.github.sessionPullRequestDetails(session.userId, row.repository, row.prNumber))
        if (details.state !== "open" || details.headSha !== headSha) return { handled: false }
        const updated = await this.store.updateSessionPullRequest(row.repository, row.prNumber,
          headSha === current.headSha ? { status: current.status === "closed" ? "open" : current.status } : {
            headSha, status: "open", greptileCleanSha: null, bugbotCleanSha: null,
            greptileTriggeredSha: null, bugbotTriggeredSha: null, pendingPrompt: null, pendingOperationKey: null,
          }, current)
        if (!updated) continue
        await this.triggerReviews(session.userId, updated)
        if (updated.pendingPrompt) void this.deliverWhenIdle(updated.repository, updated.prNumber).catch(() => {})
        return { handled: true }
      }
    }
    return { handled: false }
  }

  private async onComment(payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CommentEvent.safeParse(payload)
    if (!parsed.success) return { handled: false }
    const { action, repository, comment, review, issue, pull_request } = parsed.data
    const editedSummary = action === "edited" && issue?.pull_request &&
      comment?.user.login === GREPTILE_AUTHOR && comment.body.includes("<!-- greptile_summary -->")
    if (!editedSummary && !["created", "submitted"].includes(action)) return { handled: false }
    const prNumber = pull_request?.number ?? (issue?.pull_request ? issue.number : undefined)
    if (prNumber === undefined) return { handled: false }
    const row = await this.store.getSessionPullRequest(repository.full_name, prNumber)
    const author = comment?.user.login ?? review?.user.login ?? parsed.data.sender?.login
    const body = comment?.body ?? review?.body ?? ""
    if (!author || !body?.trim()) return { handled: false }
    // A comment pinned to an earlier commit is stale; verdicts always apply to the tracked head.
    const commitId = comment?.commit_id ?? review?.commit_id
    if (author === GREPTILE_AUTHOR || author === BUGBOT_AUTHOR) {
      if (!row || row.status !== "open" || (commitId && commitId !== row.headSha)) return { handled: false }
      const reviewed = reviewedSha(body, row.headSha.toLowerCase())
      if (!commitId && reviewed && reviewed !== row.headSha.toLowerCase()) return { handled: false }
      const reviewer = author === GREPTILE_AUTHOR ? "greptile" : "bugbot"
      if (isCleanReview(body)) {
        // Only a verdict that names the head commit (the review's commit_id or an explicit
        // SHA in the body) earns credit: an unattributed pass may describe an older commit.
        if (commitId !== row.headSha && reviewed !== row.headSha) return { handled: false }
        await this.store.markPullRequestReviewerClean(row.repository, row.prNumber, row.headSha, reviewer)
        return { handled: true, woke: false }
      }
      const name = reviewer === "greptile" ? "Greptile" : "Cursor Bugbot"
      return { handled: true, woke: await this.wake(row, eventId, `${name} reported findings:\n${excerpt(body)}`) }
    }
    // Only repository collaborators may steer the owning session; outside commenters are ignored.
    const association = comment?.author_association ?? review?.author_association
    if (!TRUSTED_ASSOCIATIONS.has(association ?? "")) return { handled: false }
    // Ignore our own app and anything carrying the reviewer trigger commands, including our own.
    const lowered = body.toLowerCase()
    if (lowered.includes(GREPTILE_TRIGGER) || lowered.includes(BUGBOT_TRIGGER)) return { handled: false }
    const appSlug = await this.github.appSlug().catch(() => null)
    if (appSlug && author === `${appSlug}[bot]`) return { handled: false }
    const detail = `${author} commented:\n${excerpt(body)}`
    const watching = await this.options.notify?.({
      event: "pr_comment", repository: repository.full_name, prNumber, head: commitId, detail, deliveryId: eventId, trackedSessionId: row?.sessionId,
    })
    // An explicit watch supplies the instructions for this session. Don't also
    // enqueue the default auto-fix turn for the same delivery.
    if (!row || row.status !== "open" || (commitId && commitId !== row.headSha) || watching?.has(row.sessionId)) {
      return { handled: !!watching?.size }
    }
    return { handled: true, woke: await this.wake(row, eventId, detail) }
  }

  private async onCheck(event: string, payload: Record<string, unknown>, eventId: string): Promise<{ handled: boolean; woke?: boolean }> {
    const parsed = CheckEvent.safeParse(payload)
    if (!parsed.success || parsed.data.action !== "completed") return { handled: false }
    const check = event === "check_run" ? parsed.data.check_run : parsed.data.check_suite
    if (!check?.conclusion) return { handled: false }
    const name = check.name ?? check.app?.name ?? event
    let woke = false
    let watched = false
    const detail = `CI check "${name}" concluded ${check.conclusion} on commit ${check.head_sha}.`
    const numbers = check.pull_requests.length ? check.pull_requests.map(pr => pr.number) : [undefined]
    for (const number of numbers) {
      const row = number && FAILING_CONCLUSIONS.has(check.conclusion)
        ? await this.store.getSessionPullRequest(parsed.data.repository.full_name, number) : null
      const watching = event === "check_run" && !check.name ? undefined : await this.options.notify?.({
        event: "ci_completed", repository: parsed.data.repository.full_name, prNumber: number, trackedSessionId: row?.sessionId,
        checkName: event === "check_run" ? check.name : undefined, head: check.head_sha, detail, deliveryId: eventId,
      })
      if (watching?.size) watched = true
      if (!row || isTerminalPullRequestStatus(row.status) || check.head_sha !== row.headSha) continue
      // A failing check on the head commit reopens a loop both reviewers had passed.
      const open = row.status === "clean" ? await this.store.updateSessionPullRequest(
        row.repository, row.prNumber, { status: "open" }, row) : row
      if (!open || watching?.has(open.sessionId)) continue
      woke = await this.wake(open, eventId, detail) || woke
    }
    return { handled: woke || watched, woke }
  }

  // A transient failure throws, failing the delivery so GitHub retries it. A busy session
  // queues the wake durably instead, delivered as soon as its active turn completes.
  private async wake(row: SessionPullRequest, eventId: string, detail: string): Promise<boolean> {
    if (row.status !== "open") return false
    const session = await this.store.getSession(row.sessionId)
    if (!session) return false
    if (!await this.canWake(session.userId, row)) return false
    const prompt = [
      `GitHub reported activity on your pull request ${row.repository}#${row.prNumber} (branch ${row.branch}, commit ${row.headSha}).`,
      detail,
      "Address what is actionable in the existing checkout: fix the findings, commit, and push the update through the Moyai pull request flow for this branch.",
      `Do not post pull request comments from this session and never write ${GREPTILE_TRIGGER} or "${BUGBOT_TRIGGER}": Moyai re-requests both reviewers automatically on your next push, and your own replies would wake this session again. When a finding needs no change, explain that in your turn summary instead.`,
    ].join("\n\n")
    const operationKey = `${prReviewWakePrefix}${row.prNumber}:${row.headSha}:${eventId}`
    try {
      if (await this.store.hasUnfinishedRun(row.sessionId)) {
        throw Object.assign(new Error("This session is busy."), { statusCode: 409 })
      }
      return await this.withRetries(async () => {
        if (!await this.canWake(session.userId, row)) return false
        await this.sessions.startTurn({
          sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt, operationKey,
        })
        return true
      })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 409) throw error
      // The newest wake wins; once delivered, the session sees the pull request's full state.
      const queued = await this.store.updateSessionPullRequest(row.repository, row.prNumber, {
        pendingPrompt: prompt, pendingOperationKey: operationKey,
      }, row)
      if (!queued) return false
      void this.deliverWhenIdle(row.repository, row.prNumber).catch(() => {})
    }
    return true
  }

  /** Re-arm queued wakes and conflict-skipped review triggers after a restart. */
  async resumePendingWakes(): Promise<void> {
    for (const row of await this.store.listPendingPullRequestWakes()) {
      void this.deliverWhenIdle(row.repository, row.prNumber).catch(() => {})
    }
    for (const row of await this.store.listPendingPullRequestTriggers()) {
      void this.watchPendingTriggers(row.repository, row.prNumber).catch(() => {})
    }
  }

  private async watchPendingTriggers(repository: string, prNumber: number): Promise<void> {
    const watcher = `${repository.toLowerCase()}#${prNumber}`
    if (this.triggerWatchers.has(watcher)) {
      this.pendingTriggerRechecks.add(watcher)
      return
    }
    this.triggerWatchers.add(watcher)
    try {
      const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS
      let failures = 0
      for (;;) {
        await sleep(this.options.conflictPollMs ?? CONFLICT_POLL_MS, undefined, { ref: false })
        try {
          const row = await this.store.getSessionPullRequest(repository, prNumber)
          if (!row || row.status !== "open") return
          if (row.greptileTriggeredSha === row.headSha && row.bugbotTriggeredSha === row.headSha) return
          const session = await this.store.getSession(row.sessionId)
          if (!session) return
          const details = await this.withRetries(() =>
            this.github.sessionPullRequestDetails(session.userId, row.repository, row.prNumber))
          failures = 0
          if (details.state === "closed" || (details.headSha && details.headSha !== row.headSha)) return
          if (details.mergeable !== true || details.mergeableState === "dirty" || details.mergeableState === "unknown") continue
          await this.triggerReviews(session.userId, row)
        } catch {
          await sleep(delays[Math.min(failures++, delays.length - 1)] ?? CONFLICT_POLL_MS, undefined, { ref: false })
        }
      }
    } finally {
      this.triggerWatchers.delete(watcher)
      if (this.pendingTriggerRechecks.delete(watcher)) {
        const row = await this.store.getSessionPullRequest(repository, prNumber)
        if (row?.status === "open" && (row.greptileTriggeredSha !== row.headSha || row.bugbotTriggeredSha !== row.headSha)) {
          void this.watchPendingTriggers(repository, prNumber).catch(() => {})
        }
      }
    }
  }

  // A new push clears the queued wake with its head commit, and startTurn deduplicates
  // by operation key, so polling until the turn finishes can only deliver it once. A wake
  // queued on a loop that went clean still delivers; only a closed pull request drops it.
  private async deliverWhenIdle(repository: string, prNumber: number): Promise<void> {
    const watcher = `${repository.toLowerCase()}#${prNumber}`
    if (this.watchers.has(watcher)) {
      // A restart request (e.g. a reopen racing a stale closed lookup) must survive the
      // active watcher's exit: record it so the release below rechecks the row.
      this.pendingWatcherRechecks.add(watcher)
      return
    }
    this.watchers.add(watcher)
    try {
      await this.watchPendingWake(repository, prNumber)
    } finally {
      this.watchers.delete(watcher)
      if (this.pendingWatcherRechecks.delete(watcher)) {
        const row = await this.store.getSessionPullRequest(repository, prNumber)
        if (row?.pendingPrompt && row.pendingOperationKey && !isTerminalPullRequestStatus(row.status)) {
          void this.deliverWhenIdle(repository, prNumber).catch(() => {})
        }
      }
    }
  }

  private async watchPendingWake(repository: string, prNumber: number): Promise<void> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS
    let failures = 0
    for (;;) {
      await sleep(this.options.idlePollMs ?? IDLE_POLL_MS, undefined, { ref: false })
      try {
        const row = await this.store.getSessionPullRequest(repository, prNumber)
        if (!row?.pendingPrompt || !row.pendingOperationKey || isTerminalPullRequestStatus(row.status)) return
        const session = await this.store.getSession(row.sessionId)
        if (!session) return
        if (await this.store.hasUnfinishedRun(row.sessionId)) continue
        const details = await this.withRetries(() =>
          this.github.sessionPullRequestDetails(session.userId, row.repository, row.prNumber))
        // A lookup that came back refills the transient budget, so isolated flakes
        // spread across a long conflict park never add up to an abandoned wake.
        failures = 0
        // A reopen can land while this lookup is in flight; the `pull_request: closed`
        // webhook owns the closed status and pending cleanup, so only stop watching.
        if (details.state === "closed") return
        if (details.headSha && details.headSha !== row.headSha) {
          // GitHub already has a newer commit; never deliver a wake for an older one.
          await this.store.clearPendingPullRequestWake(repository, prNumber, row.pendingOperationKey)
          return
        }
        // A base-branch change can clear a conflict without a push to this branch, so a
        // conflicted pull request parks the queued wake and keeps checking. Unknown
        // mergeability means GitHub is still computing it; wait for a confirmed answer.
        if (details.mergeable !== true || details.mergeableState === "dirty" || details.mergeableState === "unknown") {
          await sleep(this.options.conflictPollMs ?? CONFLICT_POLL_MS, undefined, { ref: false })
          continue
        }
        // The checks take time; deliver only the exact wake read above.
        const current = await this.store.getSessionPullRequest(repository, prNumber)
        if (!current || isTerminalPullRequestStatus(current.status)) return
        if (current.headSha !== row.headSha || current.pendingOperationKey !== row.pendingOperationKey) continue
        await this.sessions.startTurn({
          sessionId: session.id, userId: session.userId, teamId: session.teamId,
          prompt: row.pendingPrompt, operationKey: row.pendingOperationKey,
        })
        await this.store.clearPendingPullRequestWake(repository, prNumber, row.pendingOperationKey)
        return
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 409) {
          // The session is merely busy again, not failing; keep the budget full.
          failures = 0
          continue
        }
        await sleep(delays[Math.min(failures++, delays.length - 1)] ?? CONFLICT_POLL_MS, undefined, { ref: false })
        continue
      }
    }
  }
}
