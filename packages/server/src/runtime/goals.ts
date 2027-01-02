import type { Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SessionWake } from "./session-wakes.js"
import { wakePrefix } from "./tasks.js"
import { goalStore } from "../plugins/goals/store.js"

export type GoalState = "active" | "verifying" | "paused" | "blocked" | "done" | "cancelled" | "expired"

export type GoalCriterionStatus = "pending" | "passed" | "failed"

/** An acceptance criterion the goal is verified against, with the external evidence recorded when it passes. */
export type GoalCriterion = {
  text: string
  status: GoalCriterionStatus
  evidence?: string
}

/** One persistent goal per session; the session is its executor, the server its ledger. */
export type Goal = {
  sessionId: string
  userId: string
  teamId: string | null
  /** The run that created the goal; its Slack thread binding carries every later tick. */
  originRunId: string
  /** Only the run queued for the current verification wake can confirm the claim. */
  verificationRunId?: string
  slack: SessionWake["slack"]
  /** The creating turn carried the owner's authority, so scheduled ticks may keep the conversation's access. */
  authorized?: boolean
  objective: string
  criteria: GoalCriterion[]
  state: GoalState
  /** Latest progress, blocker or completion evidence, written by goal_update. */
  note: string
  ticks: number
  /** Watchdog re-arms in a row since the last goal_update; cleared by goal_update and by a resume. */
  missedUpdates?: number
  /** Blocked reports in a row from the goal's own rechecks; each one doubles the wait before the next. */
  blockedRechecks?: number
  /** The recheck that last added to blockedRechecks, so a second report from it counts once. */
  blockedRecheckRunId?: string
  /** Optional budgets: null means the goal runs until met (or the owner stops it). */
  maxTicks: number | null
  expiresAt: string | null
  intervalSeconds: number
  lastTickAt: string
  createdAt: string
  updatedAt: string
}

export type GoalCriterionUpdate = {
  /** 1-based position in the goal's criteria list, as shown by goal_status and the tick prompt. */
  index: number
  status: GoalCriterionStatus
  /** The external evidence (test run, PR state, file) backing a "passed" status. */
  evidence?: string
}

export type GoalUpdate = {
  status: "continue" | "blocked" | "done"
  note: string
  nextCheckSeconds?: number
  criteria?: GoalCriterionUpdate[]
}

export const LIVE_GOAL_STATES: GoalState[] = ["active", "verifying", "paused", "blocked"]

/** Goals still in flight. */
export function liveGoals(store: Pick<Store, "slice">): Promise<Goal[]> {
  return goalStore(store).listGoals(LIVE_GOAL_STATES)
}
const DEFAULT_INTERVAL_SECONDS = 900
const MIN_INTERVAL_SECONDS = 60
const MAX_INTERVAL_SECONDS = 24 * 60 * 60
const MAX_MAX_TICKS = 100_000
const MAX_MAX_HOURS = 24 * 365
const BLOCKED_RECHECK_MS = 24 * 60 * 60 * 1000
const MAX_BLOCKED_RECHECK_MS = 7 * BLOCKED_RECHECK_MS

/**
 * A blocker that outlives its first daily recheck is usually a person who has not
 * answered. Each unchanged recheck doubles the wait, up to a week, so the session
 * is not woken (and the owner not pinged) every day for a question already asked.
 */
function blockedRecheckMs(rechecks: number) {
  return Math.min(BLOCKED_RECHECK_MS * 2 ** Math.min(rechecks, 3), MAX_BLOCKED_RECHECK_MS)
}

function days(ms: number) {
  const count = Math.round(ms / BLOCKED_RECHECK_MS)
  return count === 1 ? "a day" : `${count} days`
}
const SWEEP_INTERVAL_MS = 60_000
/** A tick that ended without goal_update and left no wake is re-armed after this. */
const MIN_GRACE_MS = 10 * 60_000
/**
 * Re-arms in a row without goal_update before the watchdog pauses the goal. A
 * turn that cannot reach goal_update (the tool is not mounted on it, or it
 * keeps dying) would otherwise wake the session forever with nothing to show.
 */
export const MAX_MISSED_UPDATES = 3

const STALLED_NOTE = `Paused by Moyai: ${MAX_MISSED_UPDATES + 1} checks in a row ended without goal_update, so no progress could be recorded. Send !goal resume to try again, or !goal cancel.`

/** The note without the stall notice, so a resumed check is not told the goal is paused and a second stall adds no second copy. */
function withoutStalledNote(note: string) {
  return note.startsWith(STALLED_NOTE) ? note.slice(STALLED_NOTE.length).trimStart() : note
}

export function stalledGoalNote(note: string) {
  return [STALLED_NOTE, withoutStalledNote(note)].filter(Boolean).join("\n\n").slice(0, 4000)
}

const grace = (goal: Goal) => Math.max(2 * goal.intervalSeconds * 1000, MIN_GRACE_MS)

/** Leads the note of a goal parked because its scheduled checks have no way to report. */
export const UNREPORTABLE_NOTE = "Paused by Moyai: scheduled checks in this session run without the goal tools, so they cannot report progress or close the goal. Message the session to keep working it."

export const goalWakeId = (sessionId: string) => `goal:${sessionId}`

function clampInterval(seconds: number | undefined, fallback: number) {
  if (seconds === undefined) return fallback
  return Math.min(Math.max(Math.trunc(seconds), MIN_INTERVAL_SECONDS), MAX_INTERVAL_SECONDS)
}

function applyCriterionUpdates(criteria: GoalCriterion[], updates: GoalCriterionUpdate[] | undefined): GoalCriterion[] {
  if (!updates?.length) return criteria
  const next = criteria.map(criterion => ({ ...criterion }))
  for (const update of updates) {
    const criterion = Number.isInteger(update.index) ? next[update.index - 1] : undefined
    if (!criterion) throw new Error(`There is no criterion ${update.index}; the goal has ${next.length}. Indexes are 1-based.`)
    const evidence = update.evidence?.trim().slice(0, 1000)
    if (update.status === "passed" && !evidence && !criterion.evidence) {
      throw new Error(`Criterion ${update.index} cannot pass without evidence: cite the external check (test run, PR state, file) that proves it.`)
    }
    criterion.status = update.status
    if (evidence) criterion.evidence = evidence
    else if (update.status === "pending") delete criterion.evidence
  }
  return next
}

function formatCriterion(criterion: GoalCriterion, index: number): string {
  const mark = criterion.status === "passed" ? "✓" : criterion.status === "failed" ? "✗" : "·"
  return `${index + 1}. [${mark}] ${criterion.text}${criterion.evidence ? ` — evidence: ${criterion.evidence}` : ""}`
}

/**
 * A time box is a request for that much work, not only a deadline: without this
 * line a goal closes as soon as its criteria pass, minutes into a requested hour.
 */
export function timeBoxReminder(expiresAt: string | null, now: Date): string {
  if (expiresAt === null) return ""
  const minutes = Math.floor((Date.parse(expiresAt) - now.getTime()) / 60_000)
  if (!(minutes > 0)) return ""
  const count = (value: number, unit: string) => value ? `${value} ${unit}${value === 1 ? "" : "s"}` : ""
  const left = [count(Math.floor(minutes / 60), "hour"), count(minutes % 60, "minute")].filter(Boolean).join(" ")
  return `Time box: the owner asked for work until ${expiresAt}, ${left} from now. Criteria passing early does not end a time box. Spend the remaining time making the result deeper and better checked, and claim "done" before then only when more work would not improve it. If you do finish early, tell the owner how much of the time you used.`
}

export function goalTickPrompt(goal: Goal): string {
  return [
    "Persistent goal check for this session.",
    `Objective: ${goal.objective}`,
    `Acceptance criteria:\n${goal.criteria.map(formatCriterion).join("\n")}`,
    goal.note ? `Last note: ${goal.note}` : "",
    goal.state === "blocked"
      ? "This goal is blocked. Re-check whether the blocker cleared (an owner reply, a merged PR, finished CI). If it cleared, continue the work; if not, call goal_update with status \"blocked\" again without repeating the escalation."
      : "First re-verify every acceptance criterion against external evidence (files, tests, PR state), never against your own notes. Record each verification through goal_update's criteria field ({index, status, evidence}). The server accepts status \"done\" only once every criterion is passed with evidence.",
    "Otherwise do the single next most useful unit of work. Before ending your turn, call goal_update with status \"continue\" (or \"blocked\" and what you need from the owner) and a fresh note. goal_update schedules the next check; do not use schedule_task for this goal.",
  ].filter(Boolean).join("\n\n")
}

/** The done claim is never taken at its word: a separate turn re-verifies with fresh eyes. */
function verificationPrompt(goal: Goal): string {
  return [
    "Independent verification of this session's persistent goal. A previous turn claimed the goal is done; your job is to try to falsify that claim, not to confirm it.",
    `Objective: ${goal.objective}`,
    `Claimed criteria:\n${goal.criteria.map(formatCriterion).join("\n")}`,
    goal.note ? `Completion note: ${goal.note}` : "",
    "Re-verify every criterion from scratch against external evidence (run the tests, read the PR state, open the files); do not trust the recorded evidence or your own memory of the work. If everything genuinely holds, call goal_update with status \"done\" and the fresh evidence per criterion. If anything does not hold, record the failing criteria through the criteria field and call goal_update with status \"continue\" (or \"blocked\" and what you need from the owner) so the work resumes.",
  ].filter(Boolean).join("\n\n")
}

function wrapUpPrompt(goal: Goal): string {
  return [
    "This session's persistent goal ran out of budget and is now expired.",
    `Objective: ${goal.objective}`,
    "Do not schedule more work. Verify the acceptance criteria one final time, then report to the owner what is done, what is not, and what they should do next. You may call goal_update with status \"done\" only if every criterion verifiably passes.",
  ].join("\n\n")
}

/** Mirrors SessionWakes.edit: a participant-steered Slack turn may not manage the owner's goal. */
async function goalCaller(tx: Store, current: Session, run: Run): Promise<{ slack: Goal["slack"]; authorized: boolean }> {
  const turn = await tx.turnStart(current.id, run.id)
  const source = turn?.source as Record<string, string> | undefined
  if (
    (source && (source.kind !== "slack" || source.ownerId || !source.linkId || !source.senderId))
    || (await tx.listGatewayGrants(`slack:turn:${run.id}:participant:`)).length > 0
  ) {
    throw new Error("Only the originating account can manage this session's goal.")
  }
  const live = await tx.getRun(run.id)
  const authorized = !!live && !!turn && !turn.background && !turn.taskOrigin
    && live.initiatorUserId === current.userId && live.initiatorSource === (source ? "slack" : "web")
  return { slack: source ? { linkId: source.linkId, senderId: source.senderId } : false, authorized }
}

/** What callers may see of a goal; internal identity (userId, Slack link, run ids) stays server-side. */
function summary(goal: Goal) {
  const { sessionId, objective, criteria, state, note, ticks, maxTicks, expiresAt, intervalSeconds } = goal
  return { sessionId, objective, criteria, state, note, ticks, maxTicks, expiresAt, intervalSeconds }
}

export type GoalSummary = ReturnType<typeof summary>

/**
 * Owns persistent goals: a durable record per session, owner controls, budgets,
 * and a watchdog that re-arms a tick whose turn died before scheduling the next
 * one. Ticks ride the existing session wake machinery, so delivery inherits its
 * session locks, Slack thread continuation and archived-session cleanup.
 */
export class GoalManager {
  private timer?: NodeJS.Timeout
  private sweeping?: Promise<void>

  constructor(
    private readonly store: Store,
    private readonly options: { sweepMs?: number; now?: () => Date; onChange?: (userId: string) => void } = {},
  ) {}

  private now() {
    return this.options.now?.() ?? new Date()
  }

  /** Reported after the write commits so live session-list watchers re-read fresh goal state. */
  private changed(userId: string) {
    try { this.options.onChange?.(userId) } catch { /* A notification failure never fails the write. */ }
  }

  start() {
    if (this.timer) return
    const sweep = () => {
      if (!this.sweeping) this.sweeping = this.sweep().catch(() => {
        console.warn("Could not sweep persistent goals.")
      }).finally(() => { this.sweeping = undefined })
    }
    this.timer = setInterval(sweep, this.options.sweepMs ?? SWEEP_INTERVAL_MS)
    this.timer.unref()
    sweep()
  }

  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    await this.sweeping
  }

  /** Creates this session's goal from inside the turn that starts working it. */
  async create(caller: Session, run: Run, params: {
    objective: string
    criteria: string[]
    intervalSeconds?: number
    maxTicks?: number
    maxHours?: number
  }) {
    const created = await this.store.withSession(caller.id, async (tx, current) => {
      const existing = await goalStore(tx).sessionGoal(current.id)
      if (existing && LIVE_GOAL_STATES.includes(existing.state)) {
        throw new Error(`This session already has a ${existing.state} goal. The owner can close it with !goal cancel.`)
      }
      const { slack, authorized } = await goalCaller(tx, current, run)
      const now = this.now()
      const hours = params.maxHours === undefined ? null : Math.min(Math.max(params.maxHours, 1 / 60), MAX_MAX_HOURS)
      const goal: Goal = {
        sessionId: current.id, userId: current.userId, teamId: current.teamId, originRunId: run.id, slack,
        ...(authorized && { authorized: true }),
        objective: params.objective.trim(),
        criteria: params.criteria.map(criterion => criterion.trim()).filter(Boolean)
          .map(text => ({ text, status: "pending" as const })),
        state: "active", note: "", ticks: 1,
        maxTicks: params.maxTicks === undefined ? null : Math.min(Math.max(Math.trunc(params.maxTicks), 1), MAX_MAX_TICKS),
        expiresAt: hours === null ? null : new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString(),
        intervalSeconds: clampInterval(params.intervalSeconds, DEFAULT_INTERVAL_SECONDS),
        lastTickAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString(),
      }
      if (!goal.objective || !goal.criteria.length) throw new Error("Give the goal an objective and at least one acceptance criterion.")
      // A closed predecessor may still have a pending wrap-up wake; this goal replaces it.
      await tx.removeWake(current.id, goalWakeId(current.id))
      await goalStore(tx).saveGoal(goal)
      return {
        ...summary(goal),
        reminder: ["You are working this goal now. End this and every later working turn with goal_update; the server wakes this session until the goal is done.", timeBoxReminder(goal.expiresAt, now)].filter(Boolean).join(" "),
      }
    })
    this.changed(caller.userId)
    return created
  }

  /**
   * The time box line for a check that is about to be delivered. The time left is
   * counted here, not when the check was queued: a check can wait behind a busy
   * session long after it came due. A blocked goal gets it too, since its check
   * continues the work when the blocker has cleared.
   */
  async timeBox(tx: Store, sessionId: string): Promise<string> {
    const goal = await goalStore(tx).sessionGoal(sessionId)
    if (goal?.state !== "active" && goal?.state !== "blocked") return ""
    return timeBoxReminder(goal.expiresAt, this.now())
  }

  /** Bind the verifier in the same transaction that queues the wake and consumes it. */
  async bindVerificationRun(tx: Store, run: Run) {
    const goal = await goalStore(tx).sessionGoal(run.sessionId)
    if (goal?.state === "verifying") await goalStore(tx).saveGoal({ ...goal, verificationRunId: run.id })
  }

  /**
   * A check that cannot call goal_update cannot report or close the goal, and the
   * watchdog would re-arm it forever. Park the goal instead of starting that turn.
   * A goal already past its time budget expires instead, since a parked goal is
   * never swept: the caller delivers `wrapUp` in place of the check. Returns
   * undefined when the wake should run as it is.
   */
  async holdUnreportable(tx: Store, sessionId: string): Promise<{ wrapUp?: string; notify: () => void } | undefined> {
    const goal = await goalStore(tx).sessionGoal(sessionId)
    if (!goal || (goal.state !== "active" && goal.state !== "verifying" && goal.state !== "blocked")) return
    const now = this.now()
    const notify = () => this.changed(goal.userId)
    if (goal.expiresAt !== null && now.toISOString() >= goal.expiresAt) {
      const expired: Goal = { ...goal, state: "expired", updatedAt: now.toISOString() }
      await goalStore(tx).saveGoal(expired)
      return { wrapUp: wrapUpPrompt(expired), notify }
    }
    const note = goal.note.startsWith(UNREPORTABLE_NOTE) ? goal.note : [UNREPORTABLE_NOTE, goal.note].filter(Boolean).join("\n\n").slice(0, 4000)
    await tx.removeWake(sessionId, goalWakeId(sessionId))
    await goalStore(tx).saveGoal({ ...goal, state: "paused", verificationRunId: undefined, note, updatedAt: now.toISOString() })
    return { notify }
  }

  /** The end-of-turn contract: the working session reports and the server schedules. */
  async update(caller: Session, run: Run, params: GoalUpdate) {
    const updated = await this.store.withSession(caller.id, async (tx, current) => {
      const goal = await goalStore(tx).sessionGoal(current.id)
      if (!goal) throw new Error("This session has no goal. Create one first with goal_create.")
      if (goal.state === "done" || goal.state === "cancelled") {
        throw new Error(`This goal is already ${goal.state}.`)
      }
      await goalCaller(tx, current, run)
      if (goal.state === "verifying" && goal.verificationRunId !== run.id) {
        throw new Error("Only the scheduled verification turn can update this claim. Finish your turn and wait for verification.")
      }
      const now = this.now()
      const note = params.note.trim().slice(0, 4000)
      // A verifier must supply its own result and evidence for every criterion.
      const prior = goal.state === "verifying" && params.status === "done"
        ? goal.criteria.map(({ text }) => ({ text, status: "pending" as const }))
        : goal.criteria
      const criteria = applyCriterionUpdates(prior, params.criteria)
      const base: Goal = { ...goal, verificationRunId: undefined, missedUpdates: undefined, blockedRechecks: undefined, blockedRecheckRunId: undefined, criteria, note, lastTickAt: now.toISOString(), updatedAt: now.toISOString() }
      if (params.status === "done") {
        const unmet = criteria.map(formatCriterion)
          .filter((_, index) => criteria[index].status !== "passed" || !criteria[index].evidence)
        if (unmet.length) {
          throw new Error(`The goal is not done; these criteria lack a passed status with evidence: ${unmet.join("; ")}. Record each through the criteria field ({index, status, evidence}), or keep working with status "continue".`)
        }
        if (goal.state === "paused") {
          // A pause always wins: the claim is recorded, verification waits for the owner.
          await goalStore(tx).saveGoal(base)
          return { ...summary(base), reminder: "Completion claim recorded, but the goal is paused; it is verified after !goal resume." }
        }
        if (goal.state === "verifying" || goal.state === "expired") {
          // Confirmed by the independent verification turn (or a final wrap-up report).
          await tx.removeWake(current.id, goalWakeId(current.id))
          await goalStore(tx).saveGoal({ ...base, state: "done" })
          return { ...summary({ ...base, state: "done" }), reminder: "Goal completed. Report the evidence to the owner in your reply." }
        }
        // The working turn's claim starts an independent verification turn with fresh eyes.
        const verifying: Goal = { ...base, state: "verifying" }
        await goalStore(tx).saveGoal(verifying)
        await this.arm(tx, verifying, now)
        return { ...summary(verifying), reminder: "Completion claim recorded. A separate verification turn now re-checks every criterion independently; finish your turn." }
      }
      if (goal.state === "expired") {
        // The wrap-up note still lands so status surfaces show the final state.
        await goalStore(tx).saveGoal(base)
        return { ...summary(base), reminder: "This goal is expired. Report the final state to the owner; no further checks will run." }
      }
      if (params.status === "blocked") {
        // A pause always wins: record the blocker, but never spend ticks or re-arm a paused goal.
        if (goal.state === "paused") {
          await goalStore(tx).saveGoal(base)
          return { ...summary(base), reminder: "Blocker recorded; the goal stays paused." }
        }
        // Only a resume during this turn supersedes its blocker. An ordinary pending
        // check must still be replaced by a daily recheck or expire at the budget.
        if (goal.state === "active" && (await tx.sessionWakes({ sessionId: current.id }))
          .some(wake => wake.goalId === current.id && wake.resumedDuringRunIds?.includes(run.id))) {
          await goalStore(tx).saveGoal(base)
          return { ...summary(base), reminder: "Blocker recorded, but the owner resumed this goal after your turn started; the already-scheduled check stands." }
        }
        // Only the goal's own recheck finding the same blocker backs off. A turn the
        // owner started, or the first report of a blocker, begins again at a day.
        // A message steered into the recheck makes it a turn that answers someone, so
        // it begins again at a day too and is free to reply.
        const recheck = goal.state === "blocked" && run.operationKey.startsWith(wakePrefix + goalWakeId(current.id))
          && !(await tx.listEvents(current.id)).some(event => event.runId === run.id && event.kind === "user_message" && event.payload.steered)
        // A recheck that reports twice (a retry, a corrected note) backs off and spends a tick once.
        const repeat = recheck && goal.blockedRecheckRunId === run.id
        const spent = repeat ? 0 : 1
        if ((goal.maxTicks !== null && base.ticks + spent > goal.maxTicks)
          || (goal.expiresAt !== null && now.toISOString() >= goal.expiresAt)) {
          await tx.removeWake(current.id, goalWakeId(current.id))
          await goalStore(tx).saveGoal({ ...base, state: "expired" })
          return { ...summary({ ...base, state: "expired" }), reminder: "Budget exhausted: this goal is now expired. Do not schedule more work; report what is done and what remains." }
        }
        const blockedRechecks = recheck ? (goal.blockedRechecks ?? 0) + spent : 0
        const wait = blockedRecheckMs(blockedRechecks)
        const next: Goal = {
          ...base, state: "blocked", ticks: base.ticks + spent,
          ...(blockedRechecks > 0 && { blockedRechecks, blockedRecheckRunId: run.id }),
        }
        await goalStore(tx).saveGoal(next)
        await this.arm(tx, next, new Date(now.getTime() + wait))
        return {
          ...summary(next),
          reminder: recheck
            ? `Still blocked. The owner already has your request, so do not repeat it: end this turn with no visible text unless something changed since the last check. It re-checks in ${days(wait)} and resumes when they reply or send !goal resume.`
            : "Goal parked as blocked. Tell the owner exactly what you need; it re-checks in a day, then less often while nothing changes, and resumes when they reply or send !goal resume.",
        }
      }
      if (goal.state === "paused") {
        // A pause always wins: record the report without spending ticks or budget.
        await goalStore(tx).saveGoal(base)
        return { ...summary(base), nextCheckAt: null, reminder: "Note recorded; the goal is paused, so no tick was spent and no check was scheduled." }
      }
      const interval = clampInterval(params.nextCheckSeconds, goal.intervalSeconds)
      if ((goal.maxTicks !== null && base.ticks + 1 > goal.maxTicks)
        || (goal.expiresAt !== null && now.toISOString() >= goal.expiresAt)) {
        await tx.removeWake(current.id, goalWakeId(current.id))
        await goalStore(tx).saveGoal({ ...base, state: "expired" })
        return { ...summary({ ...base, state: "expired" }), reminder: "Budget exhausted: this goal is now expired. Do not schedule more work; report what is done and what remains." }
      }
      const next: Goal = { ...base, state: "active", ticks: base.ticks + 1, intervalSeconds: interval }
      await goalStore(tx).saveGoal(next)
      await this.arm(tx, next, new Date(now.getTime() + interval * 1000))
      return {
        ...summary(next),
        nextCheckAt: new Date(now.getTime() + interval * 1000).toISOString(),
        reminder: "Next check scheduled. Finish your turn.",
      }
    })
    this.changed(caller.userId)
    return updated
  }

  async status(sessionId: string): Promise<GoalSummary | null> {
    const goal = await goalStore(this.store).sessionGoal(sessionId)
    return goal && summary(goal)
  }

  async pause(session: Session) {
    return this.transition(session, goal => {
      if (goal.state !== "active" && goal.state !== "verifying" && goal.state !== "blocked") return `This goal is ${goal.state}; only an active, verifying or blocked goal can be paused.`
      return { ...goal, state: "paused" as const }
    }, { removeWake: true })
  }

  async resume(session: Session) {
    return this.transition(session, goal => {
      if (goal.state !== "paused" && goal.state !== "blocked") return `This goal is ${goal.state}; only a paused or blocked goal can be resumed.`
      return { ...goal, state: "active" as const, missedUpdates: undefined, blockedRechecks: undefined, blockedRecheckRunId: undefined, note: withoutStalledNote(goal.note) }
    }, { armNow: true })
  }

  async cancel(session: Session) {
    return this.transition(session, goal => {
      if (!LIVE_GOAL_STATES.includes(goal.state)) return `This goal is already ${goal.state}.`
      return { ...goal, state: "cancelled" as const }
    }, { removeWake: true })
  }

  private async transition(
    session: Session,
    apply: (goal: Goal) => Goal | string,
    effect: { removeWake?: boolean; armNow?: boolean },
  ): Promise<Goal | string | null> {
    const result = await this.store.withSession(session.id, async (tx, current) => {
      const goal = await goalStore(tx).sessionGoal(current.id)
      if (!goal) return null
      const next = apply(goal)
      if (typeof next === "string") return next
      const now = this.now()
      const saved = { ...next, updatedAt: now.toISOString() }
      await goalStore(tx).saveGoal(saved)
      if (effect.removeWake) await tx.removeWake(current.id, goalWakeId(current.id))
      if (effect.armNow) {
        const unfinished = await tx.listRuns(current.id, { unfinishedOnly: true })
        await this.arm(tx, saved, now, unfinished.map(run => run.id))
      }
      return saved
    })
    if (result && typeof result === "object") this.changed(result.userId)
    return result
  }

  private async arm(tx: Store, goal: Goal, dueAt: Date, resumedDuringRunIds?: string[]) {
    const wake: SessionWake = {
      id: goalWakeId(goal.sessionId), sessionId: goal.sessionId, userId: goal.userId, teamId: goal.teamId,
      originRunId: goal.originRunId, slack: goal.slack, goalId: goal.sessionId,
      prompt: goal.state === "verifying" ? verificationPrompt(goal) : goalTickPrompt(goal),
      dueAt: dueAt.toISOString(), resumedDuringRunIds,
      ...(goal.authorized && { authorized: true }),
    }
    await tx.saveWake(wake)
  }

  private async expireWithWrapUp(tx: Store, live: Goal, now: Date): Promise<Goal> {
    const expired: Goal = { ...live, state: "expired", updatedAt: now.toISOString() }
    await goalStore(tx).saveGoal(expired)
    await tx.saveWake({
      id: goalWakeId(expired.sessionId), sessionId: expired.sessionId, userId: expired.userId,
      teamId: expired.teamId, originRunId: expired.originRunId, slack: expired.slack,
      goalId: expired.sessionId, prompt: wrapUpPrompt(expired), dueAt: now.toISOString(),
      ...(expired.authorized && { authorized: true }),
    })
    return expired
  }

  /**
   * The persistence guarantee: a goal whose tick turn died without calling
   * goal_update (and so left no pending wake) is re-armed after a grace
   * period; a goal past its budget gets one wrap-up turn and expires.
   */
  async sweep(now = this.now()) {
    for (const goal of await goalStore(this.store).listGoals(["active", "verifying", "blocked"])) {
      try {
        const expiredGoal = await this.store.withSession(goal.sessionId, async (tx, current) => {
          const live = await goalStore(tx).sessionGoal(current.id)
          if (!live || (live.state !== "active" && live.state !== "verifying" && live.state !== "blocked") || current.status === "archived") return
          // A time-boxed goal the owner never unblocks ages out; an unbudgeted one runs until stopped.
          if (live.expiresAt !== null && now.toISOString() >= live.expiresAt) {
            return this.expireWithWrapUp(tx, live, now)
          }
          const pending = (await tx.sessionWakes({ sessionId: current.id }))
            .some(wake => wake.goalId === current.id)
          if (pending || await tx.hasUnfinishedRun(current.id)) return
          if (live.state !== "blocked" && now.getTime() - Date.parse(live.lastTickAt) < grace(live)) return
          // An exhausted budget still ends in its wrap-up turn; the stall pause never replaces it.
          if (live.maxTicks !== null && live.ticks + 1 > live.maxTicks) {
            return this.expireWithWrapUp(tx, live, now)
          }
          const missedUpdates = (live.missedUpdates ?? 0) + 1
          if (missedUpdates > MAX_MISSED_UPDATES) {
            // Every re-armed check also ended without goal_update. Stop waking the
            // session; the owner sees why in the goal's note and can resume it.
            const stalled: Goal = { ...live, state: "paused", verificationRunId: undefined, note: stalledGoalNote(live.note), updatedAt: now.toISOString() }
            await goalStore(tx).saveGoal(stalled)
            return stalled
          }
          if (live.state === "blocked") {
            // A blocked goal's daily recheck that ends without goal_update counts as a miss too.
            const next: Goal = { ...live, missedUpdates, ticks: live.ticks + 1, lastTickAt: now.toISOString(), updatedAt: now.toISOString() }
            await goalStore(tx).saveGoal(next)
            await this.arm(tx, next, new Date(now.getTime() + BLOCKED_RECHECK_MS))
            return
          }
          // Restart the grace clock so a turn that keeps dying before goal_update
          // costs one re-arm per grace period, not one per sweep.
          const next: Goal = { ...live, verificationRunId: undefined, missedUpdates, ticks: live.ticks + 1, lastTickAt: now.toISOString(), updatedAt: now.toISOString() }
          await goalStore(tx).saveGoal(next)
          await this.arm(tx, next, now)
        })
        if (expiredGoal) this.changed(expiredGoal.userId)
      } catch {
        console.warn("Could not reconcile a persistent goal.")
      }
    }
  }
}
