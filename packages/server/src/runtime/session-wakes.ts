import { randomUUID } from "node:crypto"
import { Cron } from "croner"
import type { Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { PullRequestGateway } from "./pr-review-loop.js"

type Schedule = { at?: string; delaySeconds?: number; cron?: string; timezone?: string }
export type Watch = {
  repository: string
  prNumber: number
  event: "pr_comment" | "ci_completed"
  checkName?: string
  once?: boolean
}
export type WatchEvent = {
  repository: string; prNumber: number; event: Watch["event"] | "closed"
  head?: string; checkName?: string; detail: string; deliveryId: string
}
export type SessionWake = {
  id: string
  sessionId: string
  userId: string
  teamId: string | null
  originRunId: string
  slack: boolean
  prompt: string
  dueAt: string | null
  cron?: string
  timezone?: string
  watch?: Watch
  pending?: Pick<WatchEvent, "head" | "detail" | "deliveryId">
}
export type WakeQuery = { sessionId: string } | { pullRequest: string } | { due: string }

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

function summary({ id, prompt, dueAt, cron, timezone, watch }: SessionWake) {
  return { id, prompt, dueAt, cron, timezone, watch }
}

type Enqueue = (tx: Store, session: Session, wake: SessionWake) => Promise<(() => void) | undefined>

// Both ticking and webhook delivery use session locks, just like messages.
// Timers need no live sandbox. A missed interval becomes one catch-up turn.
export class SessionWakes {
  private timer?: NodeJS.Timeout
  private ticking?: Promise<void>

  constructor(
    private store: Store,
    private github: Pick<PullRequestGateway, "sessionPullRequestDetails">,
    private enqueue: Enqueue,
  ) {}

  start() {
    if (this.timer) return
    const poll = () => {
      if (!this.ticking) this.ticking = this.tick().catch(() => {
        console.warn("Could not check scheduled sessions.")
      }).finally(() => { this.ticking = undefined })
    }
    this.timer = setInterval(poll, 5000)
    this.timer.unref()
    poll()
  }

  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    await this.ticking
  }

  private async edit<T>(caller: Session, run: Run, fn: (tx: Store, rows: SessionWake[], slack: boolean) => Promise<T>) {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.status === "archived" ||
        current.userId !== caller.userId || current.teamId !== caller.teamId ||
        !["running", "waiting_approval"].includes(live.status)) throw new Error("This turn has ended.")
      const source = (await tx.turnStart(current.id, run.id))?.source as Record<string, string> | undefined
      if (source && (source.kind !== "slack" || source.ownerId || !source.linkId)) {
        throw new Error("Only the originating account can manage scheduled tasks.")
      }
      const rows = await tx.sessionWakes({ sessionId: current.id })
      return fn(tx, rows.filter(w => w.slack === !!source && w.userId === current.userId && w.teamId === current.teamId), !!source)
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
    return this.save(session, run, prompt, { dueAt: new Date(when).toISOString() })
  }

  async watch(session: Session, run: Run, prompt: string, watch: Watch) {
    if (watch.checkName && watch.event !== "ci_completed") throw new Error("Only CI watches accept checkName.")
    const repository = watch.repository.toLowerCase()
    const pr = await this.github.sessionPullRequestDetails(session.userId, repository, watch.prNumber)
      .catch(() => { throw new Error("Could not verify access to that pull request.") })
    if (pr.state !== "open") throw new Error("Choose an open pull request.")
    return this.save(session, run, prompt, { dueAt: null, watch: { ...watch, repository } })
  }

  private save(session: Session, run: Run, prompt: string, trigger: Pick<SessionWake, "cron" | "timezone" | "watch" | "dueAt">) {
    return this.edit(session, run, async (tx, rows, slack) => {
      const existing = rows.find(w => w.prompt === prompt && w.cron === trigger.cron && w.timezone === trigger.timezone &&
        (trigger.watch ? w.watch?.repository === trigger.watch.repository && w.watch.prNumber === trigger.watch.prNumber &&
          w.watch.event === trigger.watch.event && w.watch.checkName === trigger.watch.checkName &&
          !!w.watch.once === !!trigger.watch.once : !w.watch && (trigger.cron || w.dueAt === trigger.dueAt)))
      if (existing) return summary(existing)
      const wake: SessionWake = {
        id: randomUUID(), sessionId: session.id, userId: session.userId, teamId: session.teamId,
        originRunId: run.id, slack, prompt, ...trigger,
      }
      await tx.saveWake(wake)
      return summary(wake)
    })
  }

  // The existing GitHub handler filters signatures, contributors and stale reviews.
  // Keep only the latest matching signal until the session can inspect the PR.
  async notify(event: WatchEvent) {
    const pullRequest = event.repository.toLowerCase() + "#" + event.prNumber
    const matched = new Set<string>()
    for (const row of await this.store.sessionWakes({ pullRequest })) {
      if (event.event !== "closed" && (row.watch?.event !== event.event ||
        (event.event === "ci_completed" && row.watch.checkName !== event.checkName))) continue
      await this.store.withSession(row.sessionId, async (tx, current) => {
        const wake = (await tx.sessionWakes({ sessionId: row.sessionId })).find(w => w.id === row.id)
        if (!wake) return
        if (event.event === "closed" || current.status === "archived") return tx.removeWake(current.id, row.id)
        const { head, detail, deliveryId } = event
        await tx.saveWake({ ...wake, dueAt: new Date().toISOString(), pending: { head, detail, deliveryId } })
        matched.add(current.id)
      })
    }
    return matched
  }

  async tick(now = new Date()) {
    const due = now.toISOString()
    for (const row of await this.store.sessionWakes({ due })) {
      try {
        const session = await this.store.getSession(row.sessionId)
        if (!session || await this.store.hasUnfinishedRun(session.id)) continue
        // Never hold a database lock during a GitHub request.
        const pr = row.watch && await this.github.sessionPullRequestDetails(row.userId, row.watch.repository, row.watch.prNumber)
        const dispatch = await this.store.withSession(session.id, async (tx, current) => {
          const wake = (await tx.sessionWakes({ sessionId: current.id })).find(w => w.id === row.id)
          if (!wake?.dueAt || wake.dueAt !== row.dueAt || wake.pending?.deliveryId !== row.pending?.deliveryId) return
          if (current.status === "archived" || current.userId !== wake.userId || current.teamId !== wake.teamId ||
            pr?.state === "closed" || (current.botId && !(await tx.getBot(current.botId))?.enabled)) {
            return tx.removeWake(current.id, wake.id)
          }
          if (current.status === "checkpointing" || await tx.hasUnfinishedRun(current.id)) return
          if (pr && wake.pending?.head && pr.headSha !== wake.pending.head) {
            return tx.saveWake({ ...wake, dueAt: null, pending: undefined })
          }
          const next = wake.cron ? nextTime(wake.cron, wake.timezone!, now) : null
          const start = await this.enqueue(tx, current, wake)
          if (!start || (!next && (!wake.watch || wake.watch.once))) await tx.removeWake(current.id, wake.id)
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
}
