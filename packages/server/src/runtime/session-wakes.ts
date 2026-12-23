import { randomUUID } from "node:crypto"
import { Cron } from "croner"
import type { OrchestrationToolErrorClass, Run, Session, SessionCheckIn } from "@moyai/shared"
import { GitHubAccessError } from "../github.js"
import type { SessionPullRequest, Store } from "../db/store.js"
import type { PullRequestGateway } from "./pr-review-loop.js"
import { wakePrefix } from "./tasks.js"

// A recheck pass runs at most this often and takes one store batch, which bounds provider calls.
const RECONCILE_INTERVAL_MS = 5 * 60_000
// An open pull request is rechecked once it has gone this long without a write.
const RECONCILE_AFTER_MS = 6 * 60 * 60_000

type Schedule = { at?: string; delaySeconds?: number; cron?: string; timezone?: string }
export class SessionWakeError extends Error {
  constructor(readonly errorClass: OrchestrationToolErrorClass, message: string) { super(message) }
}
export type Watch = {
  repository: string
  prNumber: number
  event: "pr_comment" | "ci_completed"
  checkName?: string
  once?: boolean
}
export type WatchEvent = {
  repository: string; prNumber?: number; event: Watch["event"] | "closed" | "verify_closed"
  head?: string; checkName?: string; detail: string; deliveryId: string
}
export type SessionWake = {
  id: string
  sessionId: string
  userId: string
  teamId: string | null
  originRunId: string
  connectorId?: string
  slack: false | { linkId: string; senderId: string; channel?: string; threadTs?: string }
  prompt: string
  dueAt: string | null
  cron?: string
  delaySeconds?: number
  timezone?: string
  watch?: Watch
  pending?: Pick<WatchEvent, "head" | "detail" | "deliveryId">[]
  /** Set on ticks the GoalManager owns; schedule_task never writes it. */
  goalId?: string
  /** Turns already in progress when the owner explicitly resumed a goal. */
  resumedDuringRunIds?: string[]
  /** The scheduling turn carried the owner's authority, so the timer may keep the conversation's access. */
  authorized?: boolean
}
export type WakeQuery = { sessionId: string } | { userId: string } | { pullRequest: string } | { ciRepository: string } | { due: string }

function nextTime(expression: string, timezone: string, now: Date) {
  if (expression.split(/\s+/).length !== 5) throw new SessionWakeError("orchestration.invalid_schedule", "Use a five-field cron expression.")
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone })
    const job = new Cron(expression, { timezone, paused: true })
    try {
      const next = job.nextRun(now)
      if (next) return next.toISOString()
    } finally { job.stop() }
  } catch { throw new SessionWakeError("orchestration.invalid_schedule", "Check the cron expression and IANA timezone.") }
  throw new SessionWakeError("orchestration.invalid_schedule", "This schedule has no future occurrences.")
}

function summary({ id, prompt, dueAt, cron, timezone, watch, slack }: SessionWake) {
  return { id, prompt, dueAt, cron, timezone, watch, destination: slack ? "slack" : "session" }
}

/** What the session list says about a quiet session that will resume by itself. Goal ticks have their own label. */
export function sessionCheckIn(wakes: SessionWake[]): SessionCheckIn | undefined {
  const own = wakes.filter(wake => !wake.goalId)
  const timers = own.filter(wake => wake.dueAt).sort((a, b) => a.dueAt!.localeCompare(b.dueAt!))
  if (timers.length) return { at: timers[0].dueAt, ...(timers.every(wake => wake.cron) && !own.some(wake => wake.watch) && { recurring: true }) }
  const watch = own.find(wake => wake.watch)?.watch
  return watch && { at: null, waitingOn: watch.event === "ci_completed" ? "ci" : "review" }
}

type Enqueue = (tx: Store, session: Session, wake: SessionWake) => Promise<(() => void) | undefined>

// Both ticking and webhook delivery use session locks, just like messages.
// Timers need no live sandbox. A missed interval becomes one catch-up turn.
export class SessionWakes {
  private timer?: NodeJS.Timeout
  private polling?: Promise<void>
  private stopping = false
  private checks?: Promise<void>
  private reconciledAt = 0

  constructor(
    private store: Store,
    private github: Pick<PullRequestGateway, "sessionPullRequestDetails">,
    private enqueue: Enqueue,
    /** Runs when a recheck, not a webhook, is first to record a merge. */
    private onMerged?: (pr: SessionPullRequest) => Promise<void>,
  ) {}

  start() {
    if (this.timer) return
    this.stopping = false
    const poll = () => {
      if (!this.polling) this.polling = this.poll(new Date()).catch(() => {
        console.warn("Could not check scheduled sessions.")
      }).finally(() => { this.polling = undefined })
    }
    this.timer = setInterval(poll, 5000)
    this.timer.unref()
    poll()
  }

  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    this.stopping = true
    await this.polling
    await this.checks
  }

  private async edit<T>(
    caller: Session, run: Run,
    fn: (tx: Store, rows: SessionWake[], slack: SessionWake["slack"], authorized: boolean) => Promise<T>,
  ) {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.status === "archived" ||
        current.userId !== caller.userId || current.teamId !== caller.teamId ||
        !["running", "waiting_approval"].includes(live.status)) throw new SessionWakeError("orchestration.turn_ended", "This turn has ended.")
      const turn = await tx.turnStart(current.id, run.id)
      const source = turn?.source as Record<string, string> | undefined
      if (
        (source && (source.kind !== "slack" || source.ownerId || !source.linkId || !source.senderId))
        || (await tx.listGatewayGrants(`slack:turn:${run.id}:participant:`)).length > 0
      ) {
        throw new SessionWakeError("orchestration.scope_denied", "Only the originating account can manage scheduled tasks.")
      }
      const rows = await tx.sessionWakes({ sessionId: current.id })
      // An owner in the web chat can also stop their Slack timers. Neither
      // a Slack turn nor an unattended turn may reach across destinations.
      const ownerChat = !!turn && !source && !turn.background && !turn.taskOrigin
      const slack = source ? {
        linkId: source.linkId, senderId: source.senderId, channel: source.channel, threadTs: source.threadTs,
      } : false
      // Any background turn may schedule timers, but only the owner's own turn,
      // or a timer wake that already runs with the owner's access, can mint one
      // that keeps it. GitHub watch wakes and delegated results never do.
      const ownerWake = live.operationKey.startsWith(wakePrefix) && turn?.interactive === true
      const authorized = !!turn && (!turn.background || ownerWake) && !turn.taskOrigin
        && live.initiatorUserId === current.userId && live.initiatorSource === (source ? "slack" : "web")
      const visible = rows.filter(w => {
        if (w.userId !== current.userId || w.teamId !== current.teamId) return false
        if (ownerChat) return true
        if (!slack || !w.slack) return !slack && !w.slack
        return w.slack.linkId === slack.linkId && w.slack.senderId === slack.senderId
      })
      if (!slack) return fn(tx, visible, slack, authorized)
      const sameThread: SessionWake[] = []
      for (const wake of visible) {
        // Older timers only stored the link and sender. Resolve their original
        // destination before allowing a duplicate, cancellation or upgrade.
        const target = wake.slack && wake.slack.channel ? wake.slack
          : (await tx.turnStart(current.id, wake.originRunId))?.source as Record<string, string> | undefined
        if (target && target.channel === slack.channel && target.threadTs === slack.threadTs) sameThread.push(wake)
      }
      return fn(tx, sameThread, slack, authorized)
    })
  }

  list(session: Session, run: Run) {
    return this.edit(session, run, async (_, rows) => ({ tasks: rows.map(summary) }))
  }

  cancel(session: Session, run: Run, id: string) {
    return this.edit(session, run, async (tx, rows) => {
      if (!rows.some(row => row.id === id)) {
        throw new SessionWakeError("orchestration.not_found_or_inaccessible", "No such scheduled task in this session.")
      }
      await tx.removeWake(session.id, id)
      return { cancelled: id }
    })
  }

  schedule(session: Session, run: Run, prompt: string, schedule: Schedule, now = new Date()) {
    const { at, delaySeconds, cron, timezone = "UTC" } = schedule
    if ([at, delaySeconds, cron].filter(v => v !== undefined).length !== 1 || (!cron && schedule.timezone)) {
      throw new SessionWakeError("orchestration.invalid_schedule", "Choose exactly one of at, delaySeconds or cron. Only cron uses timezone.")
    }
    if (cron) return this.save(session, run, prompt, { cron, timezone, dueAt: nextTime(cron, timezone, now) })
    const when = at ? Date.parse(at) : now.getTime() + delaySeconds! * 1000
    if (!Number.isFinite(new Date(when).getTime()) || when <= now.getTime()) {
      throw new SessionWakeError("orchestration.invalid_schedule", "Choose a future time.")
    }
    return this.save(session, run, prompt, { dueAt: new Date(when).toISOString(), delaySeconds })
  }

  async watch(session: Session, run: Run, prompt: string, watch: Watch) {
    if (watch.checkName && watch.event !== "ci_completed") {
      throw new SessionWakeError("orchestration.invalid_schedule", "Only CI watches accept checkName.")
    }
    const repository = watch.repository.toLowerCase()
    const pr = await this.github.sessionPullRequestDetails(session.userId, repository, watch.prNumber)
      .catch(() => { throw new SessionWakeError("orchestration.pr_access_unverified", "Could not verify access to that pull request.") })
    if (pr.state !== "open") throw new SessionWakeError("orchestration.pr_closed", "Choose an open pull request.")
    return this.save(session, run, prompt, { dueAt: null, watch: { ...watch, repository } })
  }

  private save(session: Session, run: Run, prompt: string, trigger: Pick<SessionWake, "cron" | "timezone" | "watch" | "dueAt" | "delaySeconds">) {
    return this.edit(session, run, async (tx, rows, slack, authorized) => {
      const existing = rows.find(w => !!w.slack === !!slack && w.prompt === prompt && w.cron === trigger.cron && w.timezone === trigger.timezone &&
        (trigger.watch ? w.watch?.repository === trigger.watch.repository && w.watch.prNumber === trigger.watch.prNumber &&
          w.watch.event === trigger.watch.event && w.watch.checkName === trigger.watch.checkName &&
          !!w.watch.once === !!trigger.watch.once : !w.watch && (trigger.cron || w.dueAt === trigger.dueAt ||
            (trigger.delaySeconds && trigger.delaySeconds === w.delaySeconds && w.originRunId === run.id))))
      if (existing) {
        // Re-requesting a timer first minted by a background turn upgrades it to
        // the owner's authority; a background duplicate never downgrades one.
        if (authorized && !existing.authorized) {
          existing.authorized = true
          existing.originRunId = run.id
          await tx.saveWake(existing)
        }
        return summary(existing)
      }
      const wake: SessionWake = {
        id: randomUUID(), sessionId: session.id, userId: session.userId, teamId: session.teamId,
        originRunId: run.id, slack, prompt, ...trigger, ...(authorized && { authorized }),
      }
      await tx.saveWake(wake)
      return summary(wake)
    })
  }

  // Coalesce per head. A late event from a superseded commit must never
  // erase a current event while the session is busy.
  async notify(event: WatchEvent) {
    const repository = event.repository.toLowerCase()
    const matched = new Set<string>()
    // Fork checks can omit pull_requests. Queue only matching CI subscriptions
    // in this repository. Delivery verifies access and the live PR head.
    if (!event.prNumber && (event.event !== "ci_completed" || !event.head)) return matched
    const query = event.prNumber ? { pullRequest: repository + "#" + event.prNumber } : { ciRepository: repository }
    const candidates = await this.store.sessionWakes(query)
    const matching = candidates.filter(row => event.event === "closed" || event.event === "verify_closed" ||
      (row.watch?.event === event.event && row.watch.checkName === event.checkName))
    const key = (sessionId: string) => `watch:${sessionId}:${event.prNumber ?? "fork"}:${event.deliveryId}`
    const ids = new Set(matching.map(row => row.id))
    for (const sessionId of new Set(matching.map(row => row.sessionId))) {
      await this.store.withSession(sessionId, async (tx, current) => {
        const rows = (await tx.sessionWakes({ sessionId })).filter(w => ids.has(w.id))
        if (!rows.length) return
        if (event.event === "closed" || current.status === "archived") {
          for (const wake of rows) await tx.removeWake(sessionId, wake.id)
          return
        }
        matched.add(sessionId)
        // Only signals that can start a turn need a receipt. A retried close
        // must recheck watches that saw the PR open on the previous attempt.
        if (event.event !== "verify_closed" && !await tx.recordWebhookDelivery(key(sessionId), "github-watch")) return
        const { head, detail, deliveryId } = event
        for (const wake of rows) {
          // A delayed close may refer to a reopened PR. Check it as the watch
          // owner without turning the close into a comment or CI signal.
          const pending = event.event === "verify_closed" ? wake.pending :
            [{ head, detail, deliveryId }, ...(wake.pending ?? []).filter(signal => signal.head !== head)]
          await tx.saveWake({ ...wake, dueAt: new Date().toISOString(), pending })
        }
      })
    }
    return matched
  }

  async tick(now = new Date()) {
    await this.poll(now)
    await this.checks
  }

  private async poll(now: Date) {
    const rows = await this.store.sessionWakes({ due: now.toISOString() })
    // Don't stall the timer poller on external requests. Only active GitHub
    // calls are drained at shutdown, never the rest of the backlog.
    if (!this.checks && !this.stopping) {
      const queue = rows.filter(row => row.watch).values()
      const closes = this.store.duePullRequestCloses(now.toISOString()).then(rows => rows.values()).catch(() => {
        console.warn("Could not load pending pull request checks.")
        return []
      })
      // Webhooks are the fast path, but GitHub never retries a failed delivery.
      // Recheck a small batch of open pull requests so a missed merge still lands.
      const sweep = now.getTime() - this.reconciledAt >= RECONCILE_INTERVAL_MS
      if (sweep) this.reconciledAt = now.getTime()
      const stale = !sweep ? [] : this.store.stalePullRequests(new Date(now.getTime() - RECONCILE_AFTER_MS).toISOString())
        .then(rows => rows.values()).catch(() => {
          console.warn("Could not load pull requests to recheck.")
          return []
        })
      const worker = async () => {
        for (const row of queue) {
          if (this.stopping) return
          await this.deliver(row, now)
        }
        for (const pr of await closes) {
          if (this.stopping) return
          await this.checkClose(pr, now)
        }
        for (const pr of await stale) {
          if (this.stopping) return
          await this.reconcile(pr, now)
        }
      }
      this.checks = Promise.all(Array.from({ length: 4 }, worker)).then(() => { this.checks = undefined })
    }
    for (const row of rows) {
      if (this.stopping) return
      if (!row.watch) await this.deliver(row, now)
    }
  }

  private async checkClose(row: SessionPullRequest, now: Date) {
    const { repository, prNumber } = row
    try {
      const owner = await this.store.getSession(row.sessionId)
      const live = owner && await this.github.sessionPullRequestDetails(owner.userId, repository, prNumber)
        .catch(error => {
          if (error instanceof GitHubAccessError && [401, 403, 404, 410].includes(error.statusCode)) return null
          throw error
        })
      if (live?.state === "open") {
        await this.store.updateSessionPullRequest(repository, prNumber, {
          status: live.headSha === row.headSha && row.status === "clean" ? "clean" : "open",
          headSha: live.headSha, closeCheckAt: null,
        }, row)
        return
      }
      if (live?.merged) return await this.recordMerge(row, live.headSha)
      // A reopen can precede its webhook. Persist a fresh check for each watch
      // before clearing this retry, even when the tracking owner has lost access.
      await this.notify({
        repository, prNumber, event: "verify_closed", detail: "",
        deliveryId: `verify-close:${repository}#${prNumber}:${row.closeCheckAt}`,
      })
      await this.store.updateSessionPullRequest(repository, prNumber,
        live ? { status: "closed", headSha: live.headSha, closeCheckAt: null } : { closeCheckAt: null }, row)
    } catch {
      await this.store.updateSessionPullRequest(repository, prNumber, {
        closeCheckAt: new Date(now.getTime() + 60_000).toISOString(),
      }, row).catch(() => console.warn("Could not reschedule a pull request check."))
    }
  }

  /** Record a merge the webhook did not deliver, with the same side effects as the webhook path. */
  private async recordMerge(row: SessionPullRequest, headSha: string) {
    const { repository, prNumber } = row
    const merged = await this.store.updateSessionPullRequest(repository, prNumber, { status: "merged", headSha, closeCheckAt: null }, row)
    if (!merged) return
    await this.onMerged?.(merged).catch(() => {})
    await this.notify({ repository, prNumber, event: "closed", detail: "", deliveryId: `recheck-merge:${repository}#${prNumber}` })
  }

  private async reconcile(row: SessionPullRequest, now: Date) {
    const { repository, prNumber } = row
    try {
      const owner = await this.store.getSession(row.sessionId)
      const live = owner && await this.github.sessionPullRequestDetails(owner.userId, repository, prNumber)
      if (live?.merged) return await this.recordMerge(row, live.headSha)
      // An unmerged close goes through the usual close verification. Any other
      // answer only refreshes updatedAt, which spaces out the next recheck.
      await this.store.updateSessionPullRequest(repository, prNumber,
        live?.state === "closed" ? { closeCheckAt: now.toISOString() } : {}, row)
    } catch {
      await this.store.updateSessionPullRequest(repository, prNumber, {}, row)
        .catch(() => console.warn("Could not reschedule a pull request recheck."))
    }
  }

  private async deliver(row: SessionWake, now: Date) {
    try {
      const session = await this.store.getSession(row.sessionId)
      if (!session || await this.store.hasUnfinishedRun(session.id) || this.stopping) return
      // Never hold a database lock during a GitHub request. Recheck local
      // eligibility under the lock even if GitHub is unreachable.
      const pr = row.watch && await this.github.sessionPullRequestDetails(row.userId, row.watch.repository, row.watch.prNumber)
        .catch(error => error instanceof GitHubAccessError && [401, 403, 404, 410].includes(error.statusCode)
          ? { state: "closed" as const, headSha: "" } : null)
      if (this.stopping) return
      const dispatch = await this.store.withSession(session.id, async (tx, current) => {
        const wake = (await tx.sessionWakes({ sessionId: current.id })).find(w => w.id === row.id)
        if (!wake?.dueAt || wake.dueAt !== row.dueAt || wake.pending?.[0]?.deliveryId !== row.pending?.[0]?.deliveryId) return
        if (current.status === "archived" || current.userId !== wake.userId || current.teamId !== wake.teamId ||
          pr?.state === "closed" || (current.botId && !(await tx.getBot(current.botId))?.enabled)) {
          return tx.removeWake(current.id, wake.id)
        }
        if (current.status === "checkpointing" || await tx.hasUnfinishedRun(current.id)) return
        if (pr === null) {
          await tx.saveWake({ ...wake, dueAt: new Date(now.getTime() + 60_000).toISOString() })
          return
        }
        if (pr) {
          const match = wake.pending?.find(signal => !signal.head || signal.head === pr.headSha)
          if (!match) return tx.saveWake({ ...wake, dueAt: null, pending: undefined })
          wake.pending = [match]
        }
        const next = wake.cron ? nextTime(wake.cron, wake.timezone!, now) : null
        const start = await this.enqueue(tx, current, wake)
        // A temporarily unavailable Slack destination is not a delivery.
        if (!start) return
        if (!next && (!wake.watch || wake.watch.once)) await tx.removeWake(current.id, wake.id)
        else await tx.saveWake({ ...wake, dueAt: next, pending: undefined })
        return start
      })
      dispatch?.()
    } catch {
      // Retry transient failures independently, without logging private instructions.
      console.warn("Could not deliver a scheduled session wake.")
    }
  }
}
