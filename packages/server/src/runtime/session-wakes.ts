import { randomUUID } from "node:crypto"
import { Cron } from "croner"
import type { Run, Session } from "@moyai/shared"
import { GitHubAccessError } from "../github.js"
import type { Store } from "../db/store.js"
import type { PullRequestGateway } from "./pr-review-loop.js"
import { wakePrefix } from "./tasks.js"

type Schedule = { at?: string; delaySeconds?: number; cron?: string; timezone?: string }
export type Watch = {
  repository: string
  prNumber: number
  event: "pr_comment" | "ci_completed"
  checkName?: string
  once?: boolean
}
export type WatchEvent = {
  repository: string; prNumber?: number; event: Watch["event"] | "closed"
  trackedSessionId?: string
  head?: string; checkName?: string; detail: string; deliveryId: string
}
export type SessionWake = {
  id: string
  sessionId: string
  userId: string
  teamId: string | null
  originRunId: string
  connectorId?: string
  slack: false | { linkId: string; senderId: string }
  prompt: string
  dueAt: string | null
  cron?: string
  delaySeconds?: number
  timezone?: string
  watch?: Watch
  pending?: Pick<WatchEvent, "head" | "detail" | "deliveryId">[]
  lastRunId?: string
  consecutiveSignInFailures?: number
  pausedForSignIn?: boolean
}
export type WakeQuery = { sessionId: string } | { userId: string } | { pullRequest: string } | { ciRepository: string } | { due: string }

function nextTime(expression: string, timezone: string, now: Date) {
  if (expression.split(/\s+/).length !== 5) throw new Error("Use a five-field cron expression.")
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone })
    const job = new Cron(expression, { timezone, paused: true })
    try {
      const next = job.nextRun(now)
      if (next) return next.toISOString()
    } finally { job.stop() }
  } catch { throw new Error("Check the cron expression and IANA timezone.") }
  throw new Error("This schedule has no future occurrences.")
}

function summary({ id, prompt, dueAt, cron, timezone, watch, slack, pausedForSignIn }: SessionWake) {
  return { id, prompt, dueAt, cron, timezone, watch, destination: slack ? "slack" : "session",
    ...(pausedForSignIn && { pausedForSignIn }),
  }
}

type Enqueue = (tx: Store, session: Session, wake: SessionWake) => Promise<{ runId: string; dispatch: () => void } | undefined>
const signInFailureLimit = 3

export async function recordScheduledWakeOutcome(store: Store, run: Run, signInRequired: boolean): Promise<boolean> {
  if (!run.operationKey.startsWith(wakePrefix)) return false
  const wake = (await store.sessionWakes({ sessionId: run.sessionId })).find(row => row.lastRunId === run.id)
  if (!wake?.cron || wake.pausedForSignIn) return false
  const consecutiveSignInFailures = signInRequired ? (wake.consecutiveSignInFailures ?? 0) + 1 : 0
  const pausedForSignIn = consecutiveSignInFailures >= signInFailureLimit
  await store.saveWake({ ...wake, consecutiveSignInFailures, pausedForSignIn, lastRunId: undefined,
    dueAt: pausedForSignIn ? null : wake.dueAt,
  })
  return pausedForSignIn
}

async function resumeWake(store: Store, wake: SessionWake, dueAt: string) {
  const resumed = { ...wake, dueAt, pausedForSignIn: false, consecutiveSignInFailures: 0 }
  await store.saveWake(resumed)
  return resumed
}

export async function resumeScheduledWake(store: Store, sessionId: string, id: string, ownerId: string, now = new Date()) {
  return store.withSession(sessionId, async (tx, session) => {
    if (session.userId !== ownerId || session.status === "archived") return null
    const wake = (await tx.sessionWakes({ sessionId })).find(row => row.id === id && row.userId === ownerId)
    if (!wake?.cron || !wake.pausedForSignIn || wake.teamId !== session.teamId) return null
    const resumed = await resumeWake(tx, wake, nextTime(wake.cron, wake.timezone!, now))
    return resumed.dueAt
  })
}

// Both ticking and webhook delivery use session locks, just like messages.
// Timers need no live sandbox. A missed interval becomes one catch-up turn.
export class SessionWakes {
  private timer?: NodeJS.Timeout
  private polling?: Promise<void>
  private stopping = false
  private checks?: Promise<void>

  constructor(
    private store: Store,
    private github: Pick<PullRequestGateway, "sessionPullRequestDetails">,
    private enqueue: Enqueue,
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

  private async edit<T>(caller: Session, run: Run, fn: (tx: Store, rows: SessionWake[], slack: SessionWake["slack"]) => Promise<T>) {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.status === "archived" ||
        current.userId !== caller.userId || current.teamId !== caller.teamId ||
        !["running", "waiting_approval"].includes(live.status)) throw new Error("This turn has ended.")
      const turn = await tx.turnStart(current.id, run.id)
      const source = turn?.source as Record<string, string> | undefined
      if (source && (source.kind !== "slack" || source.ownerId || !source.linkId || !source.senderId)) {
        throw new Error("Only the originating account can manage scheduled tasks.")
      }
      const rows = await tx.sessionWakes({ sessionId: current.id })
      // An owner in the web chat can also stop their Slack timers. Neither
      // a Slack turn nor an unattended turn may reach across destinations.
      const ownerChat = !!turn && !source && !turn.background && !turn.taskOrigin
      const slack = source ? { linkId: source.linkId, senderId: source.senderId } : false
      const visible = rows.filter(w => {
        if (w.userId !== current.userId || w.teamId !== current.teamId) return false
        if (ownerChat) return true
        if (!slack || !w.slack) return !slack && !w.slack
        return w.slack.linkId === slack.linkId && w.slack.senderId === slack.senderId
      })
      return fn(tx, visible, slack)
    })
  }

  list(session: Session, run: Run) {
    return this.edit(session, run, async (_, rows) => ({ tasks: rows.map(summary) }))
  }

  cancel(session: Session, run: Run, id: string) {
    return this.edit(session, run, async (tx, rows) => {
      if (!rows.some(row => row.id === id)) throw new Error("No such scheduled task in this session.")
      await tx.removeWake(session.id, id)
      return { cancelled: id }
    })
  }

  schedule(session: Session, run: Run, prompt: string, schedule: Schedule, now = new Date()) {
    const { at, delaySeconds, cron, timezone = "UTC" } = schedule
    if ([at, delaySeconds, cron].filter(v => v !== undefined).length !== 1 || (!cron && schedule.timezone)) {
      throw new Error("Choose exactly one of at, delaySeconds or cron. Only cron uses timezone.")
    }
    if (cron) return this.save(session, run, prompt, { cron, timezone, dueAt: nextTime(cron, timezone, now) })
    const when = at ? Date.parse(at) : now.getTime() + delaySeconds! * 1000
    if (!Number.isFinite(new Date(when).getTime()) || when <= now.getTime()) throw new Error("Choose a future time.")
    return this.save(session, run, prompt, { dueAt: new Date(when).toISOString(), delaySeconds })
  }

  async watch(session: Session, run: Run, prompt: string, watch: Watch) {
    if (watch.checkName && watch.event !== "ci_completed") throw new Error("Only CI watches accept checkName.")
    const repository = watch.repository.toLowerCase()
    const pr = await this.github.sessionPullRequestDetails(session.userId, repository, watch.prNumber)
      .catch(() => { throw new Error("Could not verify access to that pull request.") })
    if (pr.state !== "open") throw new Error("Choose an open pull request.")
    return this.save(session, run, prompt, { dueAt: null, watch: { ...watch, repository } })
  }

  private save(session: Session, run: Run, prompt: string, trigger: Pick<SessionWake, "cron" | "timezone" | "watch" | "dueAt" | "delaySeconds">) {
    return this.edit(session, run, async (tx, rows, slack) => {
      const existing = rows.find(w => !!w.slack === !!slack && w.prompt === prompt && w.cron === trigger.cron && w.timezone === trigger.timezone &&
        (trigger.watch ? w.watch?.repository === trigger.watch.repository && w.watch.prNumber === trigger.watch.prNumber &&
          w.watch.event === trigger.watch.event && w.watch.checkName === trigger.watch.checkName &&
          !!w.watch.once === !!trigger.watch.once : !w.watch && (trigger.cron || w.dueAt === trigger.dueAt ||
            (trigger.delaySeconds && trigger.delaySeconds === w.delaySeconds && w.originRunId === run.id))))
      if (existing) {
        const wake = existing.pausedForSignIn && trigger.cron && trigger.dueAt
          ? await resumeWake(tx, existing, trigger.dueAt)
          : existing
        return summary(wake)
      }
      const wake: SessionWake = {
        id: randomUUID(), sessionId: session.id, userId: session.userId, teamId: session.teamId,
        originRunId: run.id, slack, prompt, ...trigger,
      }
      await tx.saveWake(wake)
      return summary(wake)
    })
  }

  // The existing GitHub handler filters signatures, contributors and stale reviews.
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
    const matching = candidates.filter(row => event.event === "closed" ||
      (row.watch?.event === event.event && row.watch.checkName === event.checkName))
    const key = (sessionId: string) => `watch:${sessionId}:${event.prNumber ?? "fork"}:${event.deliveryId}`
    // A one-shot watch might already be gone when the outer webhook retries.
    if (event.trackedSessionId && await this.store.hasWebhookDelivery(key(event.trackedSessionId))) {
      matched.add(event.trackedSessionId)
    }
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
        // Commit the receipt and every matching watch together. A later failure
        // in another session can release the outer delivery claim.
        if (!await tx.recordWebhookDelivery(key(sessionId), "github-watch")) return
        const { head, detail, deliveryId } = event
        for (const wake of rows) {
          const pending = [{ head, detail, deliveryId }, ...(wake.pending ?? []).filter(signal => signal.head !== head)]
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
      const worker = async () => {
        for (const row of queue) {
          if (this.stopping) return
          await this.deliver(row, now)
        }
      }
      this.checks = Promise.all(Array.from({ length: 4 }, worker)).then(() => { this.checks = undefined })
    }
    for (const row of rows) {
      if (this.stopping) return
      if (!row.watch) await this.deliver(row, now)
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
        else await tx.saveWake({ ...wake, dueAt: next, pending: undefined, ...(wake.cron && { lastRunId: start.runId }) })
        return start.dispatch
      })
      dispatch?.()
    } catch {
      // Retry transient failures independently, without logging private instructions.
      console.warn("Could not deliver a scheduled session wake.")
    }
  }
}
