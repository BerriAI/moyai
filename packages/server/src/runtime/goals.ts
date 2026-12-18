import {
  DEFAULT_GOAL_MAX_AGE_HOURS,
  DEFAULT_GOAL_MAX_NUDGES,
  DEFAULT_GOAL_MAX_TURNS,
  isTerminalGoalState,
  type CreateSessionGoalInput,
  type GoalCriterion,
  type GoalCriterionStatus,
  type GoalState,
  type Run,
  type Session,
  type SessionGoal,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import { goalContinuationPrefix } from "./tasks.js"

const MAX_CRITERIA = 30

export const GOAL_CONTINUATION_PREFIX = goalContinuationPrefix

export class GoalError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message)
  }
}

export interface GoalCriterionUpdate {
  id?: string
  text?: string
  status?: GoalCriterionStatus
  evidence?: string
}

export interface GoalUpdatePatch {
  criteria?: GoalCriterionUpdate[]
  replaceCriteria?: boolean
  state?: "active" | "waiting" | "blocked"
  blocker?: string
}

export type PostTurnGoalDecision =
  | { kind: "noop" }
  | { kind: "transition"; goal: SessionGoal; message: string }
  | { kind: "continue"; goal: SessionGoal; prompt: string }

function normalizeInitialCriteria(criteria?: string[]): GoalCriterion[] {
  if (!criteria?.length) return []
  return criteria.slice(0, MAX_CRITERIA).map((raw, index) => ({
    id: `c${index + 1}`,
    text: raw.trim(),
    status: "pending" as const,
  }))
}

export function buildGoal(input: Omit<CreateSessionGoalInput, "startTurn">, now = new Date()): SessionGoal {
  const objective = input.objective.trim()
  if (!objective) throw new GoalError("Goal objective is required.")
  const maxTurns = input.maxTurns ?? DEFAULT_GOAL_MAX_TURNS
  const maxAgeHours = input.maxAgeHours ?? DEFAULT_GOAL_MAX_AGE_HOURS
  const maxConsecutiveNudges = input.maxConsecutiveNudges ?? DEFAULT_GOAL_MAX_NUDGES
  const isoNow = now.toISOString()
  const expiresAt = new Date(now.getTime() + maxAgeHours * 60 * 60 * 1000).toISOString()
  return {
    objective,
    criteria: normalizeInitialCriteria(input.criteria),
    state: "active",
    budget: {
      maxTurns,
      turnsUsed: 0,
      maxConsecutiveNudges,
      consecutiveNudges: 0,
      expiresAt,
    },
    createdAt: isoNow,
    updatedAt: isoNow,
  }
}

export function mergeCriteria(
  existing: readonly GoalCriterion[],
  updates: readonly GoalCriterionUpdate[],
  replace = false,
): GoalCriterion[] {
  const list: GoalCriterion[] = replace ? [] : existing.map(item => ({ ...item }))
  const nextId = () => {
    let n = list.length + 1
    while (list.some(item => item.id === `c${n}`)) n++
    return `c${n}`
  }

  for (const update of updates) {
    const id = update.id?.trim()
    const idx = id ? list.findIndex(item => item.id === id) : -1
    if (idx >= 0) {
      const current = list[idx]
      const text = update.text?.trim() || current.text
      const status = update.status ?? current.status
      const evidence = update.evidence !== undefined ? update.evidence.trim() || undefined : current.evidence
      list[idx] = { id: current.id, text, status, ...(evidence ? { evidence } : {}) }
      continue
    }
    const text = update.text?.trim()
    if (!text) throw new GoalError(`Criterion "${id ?? "(new)"}" requires non-empty text.`)
    if (list.length >= MAX_CRITERIA) throw new GoalError(`A goal can track at most ${MAX_CRITERIA} criteria.`)
    const evidence = update.evidence?.trim() || undefined
    list.push({
      id: id || nextId(),
      text,
      status: update.status ?? "pending",
      ...(evidence ? { evidence } : {}),
    })
  }
  return list
}

export function applyGoalUpdate(
  goal: SessionGoal,
  patch: GoalUpdatePatch,
  context: { hasActiveWakes: boolean; now?: Date },
): SessionGoal {
  if (isTerminalGoalState(goal.state)) {
    throw new GoalError(`Goal is already ${goal.state} and cannot be updated.`, 409)
  }
  const now = (context.now ?? new Date()).toISOString()
  const criteria = patch.criteria
    ? mergeCriteria(goal.criteria, patch.criteria, patch.replaceCriteria)
    : goal.criteria
  const nextState: GoalState = patch.state ?? goal.state

  if (nextState === "waiting" && !context.hasActiveWakes) {
    throw new GoalError(
      "Cannot move goal to waiting without an active watch or schedule_task. Register one first or keep working.",
    )
  }

  let blocker = goal.blocker
  if (nextState === "blocked") {
    const reason = patch.blocker?.trim()
    if (!reason) throw new GoalError("Moving a goal to blocked requires a non-empty blocker reason.")
    blocker = { reason, askedAt: now }
  } else if (nextState === "active" || nextState === "waiting") {
    blocker = undefined
  }

  return {
    ...goal,
    criteria,
    state: nextState,
    budget: { ...goal.budget, consecutiveNudges: 0 },
    ...(blocker ? { blocker } : {}),
    updatedAt: now,
  }
}

export function applyGoalCompletion(goal: SessionGoal, summary: string, now = new Date()): SessionGoal {
  if (isTerminalGoalState(goal.state)) {
    throw new GoalError(`Goal is already ${goal.state}.`, 409)
  }
  if (goal.criteria.length === 0) {
    throw new GoalError("Define and verify at least one acceptance criterion via goal_update before completing the goal.")
  }
  const unmet = goal.criteria.filter(c => c.status !== "passed")
  if (unmet.length > 0) {
    const labels = unmet.map(c => `${c.id} (${c.status}): ${c.text}`).join("; ")
    throw new GoalError(`Cannot complete goal while criteria remain unmet: ${labels}`)
  }
  const missingEvidence = goal.criteria.filter(c => !c.evidence?.trim())
  if (missingEvidence.length > 0) {
    const labels = missingEvidence.map(c => `${c.id}: ${c.text}`).join("; ")
    throw new GoalError(`Every passed criterion requires verification evidence before completing: ${labels}`)
  }
  const cleanSummary = summary.trim()
  if (!cleanSummary) throw new GoalError("Provide a short completion summary.")

  return {
    ...goal,
    state: "done",
    summary: cleanSummary,
    blocker: undefined,
    budget: { ...goal.budget, turnsUsed: goal.budget.turnsUsed + 1, consecutiveNudges: 0 },
    updatedAt: now.toISOString(),
  }
}

export function applyGoalAction(goal: SessionGoal, action: "pause" | "resume" | "cancel", now = new Date()): SessionGoal {
  const isoNow = now.toISOString()
  if (action === "cancel") {
    if (isTerminalGoalState(goal.state)) {
      throw new GoalError(`Goal is already ${goal.state}.`, 409)
    }
    return {
      ...goal,
      state: "cancelled",
      blocker: undefined,
      updatedAt: isoNow,
    }
  }
  if (action === "pause") {
    if (isTerminalGoalState(goal.state)) {
      throw new GoalError(`Cannot pause a ${goal.state} goal.`, 409)
    }
    if (goal.state === "paused") return goal
    return { ...goal, state: "paused", updatedAt: isoNow }
  }
  if (goal.state !== "paused" && goal.state !== "blocked" && goal.state !== "waiting") {
    throw new GoalError(`Cannot resume a goal in state "${goal.state}".`, 409)
  }
  return {
    ...goal,
    state: "active",
    blocker: undefined,
    budget: { ...goal.budget, consecutiveNudges: 0 },
    updatedAt: isoNow,
  }
}

export function unblockGoalForUserTurn(goal: SessionGoal, now = new Date()): SessionGoal | null {
  if (goal.state !== "blocked" && goal.state !== "waiting") return null
  return {
    ...goal,
    state: "active",
    blocker: undefined,
    budget: { ...goal.budget, consecutiveNudges: 0 },
    updatedAt: now.toISOString(),
  }
}

export function evaluateGoalAfterTurn(
  goal: SessionGoal,
  runStatus: Run["status"],
  context: { hasActiveWakes: boolean; error?: string | null; now?: Date },
): PostTurnGoalDecision {
  if (goal.state !== "active") return { kind: "noop" }
  if (runStatus === "interrupted") return { kind: "noop" }

  const now = context.now ?? new Date()
  const isoNow = now.toISOString()
  const turnsUsed = goal.budget.turnsUsed + 1

  if (runStatus === "failed") {
    const reason = context.error?.trim() || "Turn failed while working on the goal."
    const blocked: SessionGoal = {
      ...goal,
      state: "blocked",
      budget: { ...goal.budget, turnsUsed },
      blocker: { reason, askedAt: isoNow },
      updatedAt: isoNow,
    }
    return { kind: "transition", goal: blocked, message: `Goal blocked after turn failure: ${reason}` }
  }

  if (context.hasActiveWakes) {
    const waiting: SessionGoal = {
      ...goal,
      state: "waiting",
      budget: { ...goal.budget, turnsUsed, consecutiveNudges: 0 },
      updatedAt: isoNow,
    }
    return { kind: "transition", goal: waiting, message: "Goal parked in waiting state until the scheduled wake or watch fires." }
  }

  const expired = Number.isFinite(Date.parse(goal.budget.expiresAt)) && now.getTime() >= Date.parse(goal.budget.expiresAt)
  if (turnsUsed >= goal.budget.maxTurns || expired) {
    const reason = expired
      ? `Goal deadline reached (${goal.budget.expiresAt}). Reply to continue or use /goal cancel.`
      : `Goal turn budget reached (${turnsUsed}/${goal.budget.maxTurns} turns). Reply to continue or use /goal cancel.`
    const blocked: SessionGoal = {
      ...goal,
      state: "blocked",
      budget: { ...goal.budget, turnsUsed },
      blocker: { reason, askedAt: isoNow },
      updatedAt: isoNow,
    }
    return { kind: "transition", goal: blocked, message: reason }
  }

  const nextNudges = goal.budget.consecutiveNudges + 1
  if (nextNudges > goal.budget.maxConsecutiveNudges) {
    const reason = "Agent ended turns without completing the goal, registering a watch/schedule_task, or reporting a blocker."
    const blocked: SessionGoal = {
      ...goal,
      state: "blocked",
      budget: { ...goal.budget, turnsUsed, consecutiveNudges: nextNudges },
      blocker: { reason, askedAt: isoNow },
      updatedAt: isoNow,
    }
    return { kind: "transition", goal: blocked, message: reason }
  }

  const updated: SessionGoal = {
    ...goal,
    budget: { ...goal.budget, turnsUsed, consecutiveNudges: nextNudges },
    updatedAt: isoNow,
  }
  return { kind: "continue", goal: updated, prompt: buildGoalContinuationPrompt(updated) }
}

export function buildGoalInitialPrompt(goal: SessionGoal): string {
  const criteriaBlock = goal.criteria.length > 0
    ? `Acceptance criteria:\n${goal.criteria.map(c => `- [${c.id}] ${c.text}`).join("\n")}`
    : "First call `goal_update` to record concise, verifiable acceptance criteria for this objective."
  return [
    `[Goal mode active — budget: ${goal.budget.maxTurns} turns]`,
    `Objective: ${goal.objective}`,
    criteriaBlock,
    "Keep working until every criterion is verified with concrete evidence. Use `goal_update` to record criteria status/evidence or mark `blocked` if a human action is required; use `watch` or `schedule_task` when waiting on external events (CI, PR reviews, timers); call `goal_complete` only after every criterion is `passed` with evidence.",
  ].join("\n\n")
}

export function buildGoalContinuationPrompt(goal: SessionGoal): string {
  const unmet = goal.criteria.filter(c => c.status !== "passed")
  const criteriaLines = goal.criteria.length === 0
    ? "- No acceptance criteria recorded yet. Call `goal_update` to record verifiable criteria."
    : unmet.length > 0
      ? unmet.map(c => `- [${c.id}] (${c.status}) ${c.text}`).join("\n")
      : "- All criteria are passed; call `goal_complete` with a summary (ensuring each criterion has evidence)."
  return [
    `[Goal continuation — turn ${goal.budget.turnsUsed}/${goal.budget.maxTurns}]`,
    `Objective: ${goal.objective}`,
    `Remaining work:\n${criteriaLines}`,
    "Continue toward completion now. Before ending this turn, either call `goal_complete`, register a `watch`/`schedule_task` if waiting on an external event, or call `goal_update` with `state: \"blocked\"` and a specific blocker.",
  ].join("\n\n")
}

export function formatGoalStatus(goal: SessionGoal, activeWakeCount = 0): string {
  const passed = goal.criteria.filter(c => c.status === "passed").length
  const lines = [
    `*Goal (${goal.state})*: ${goal.objective}`,
    `Progress: ${passed}/${goal.criteria.length} criteria passed · ${goal.budget.turnsUsed}/${goal.budget.maxTurns} turns used${activeWakeCount ? ` · ${activeWakeCount} active wake(s)` : ""}`,
  ]
  for (const c of goal.criteria) {
    const marker = c.status === "passed" ? "[x]" : c.status === "failed" ? "[!]" : "[ ]"
    lines.push(`${marker} \`${c.id}\` ${c.text}${c.evidence ? ` — ${c.evidence}` : ""}`)
  }
  if (goal.blocker) lines.push(`Blocker: ${goal.blocker.reason}`)
  if (goal.summary) lines.push(`Summary: ${goal.summary}`)
  return lines.join("\n")
}

async function clearSessionWakes(tx: Store, sessionId: string): Promise<void> {
  const wakes = await tx.sessionWakes({ sessionId })
  for (const wake of wakes) {
    await tx.removeWake(sessionId, wake.id)
  }
}

export class GoalService {
  constructor(
    private readonly store: Store,
    private readonly publishEvent?: (sessionId: string, event: Awaited<ReturnType<Store["appendEvent"]>>) => void,
  ) {}

  async setGoal(
    sessionId: string,
    userId: string,
    input: Omit<CreateSessionGoalInput, "startTurn">,
  ): Promise<{ session: Session; goal: SessionGoal }> {
    return this.store.withSession(sessionId, async (tx, current) => {
      if (current.userId !== userId) throw new GoalError("Session not found", 404)
      const goal = buildGoal(input)
      await clearSessionWakes(tx, sessionId)
      const updated = await tx.updateSession(sessionId, { goal })
      if (!updated) throw new GoalError("Session not found", 404)
      const event = await tx.appendEvent(sessionId, null, "goal_updated", { goal, action: "set" })
      this.publishEvent?.(sessionId, event)
      return { session: updated, goal }
    })
  }

  async applyAction(
    sessionId: string,
    userId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<{ session: Session; goal: SessionGoal }> {
    return this.store.withSession(sessionId, async (tx, current) => {
      if (current.userId !== userId) throw new GoalError("Session not found", 404)
      if (!current.goal) throw new GoalError("This session does not have an active goal.", 404)
      const goal = applyGoalAction(current.goal, action)
      if (action === "cancel") await clearSessionWakes(tx, sessionId)
      const updated = await tx.updateSession(sessionId, { goal })
      if (!updated) throw new GoalError("Session not found", 404)
      const event = await tx.appendEvent(sessionId, null, "goal_updated", { goal, action })
      this.publishEvent?.(sessionId, event)
      return { session: updated, goal }
    })
  }

  async updateFromTurn(caller: Session, run: Run, patch: GoalUpdatePatch): Promise<SessionGoal> {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.userId !== caller.userId) {
        throw new GoalError("This turn has ended.", 409)
      }
      if (!current.goal) {
        throw new GoalError("This session does not have a goal. Start one with /goal <objective>.", 404)
      }
      const wakes = await tx.sessionWakes({ sessionId: current.id })
      const goal = applyGoalUpdate(current.goal, patch, { hasActiveWakes: wakes.length > 0 })
      await tx.updateSession(current.id, { goal })
      const event = await tx.appendEvent(current.id, run.id, "goal_updated", { goal, action: "update" })
      this.publishEvent?.(current.id, event)
      return goal
    })
  }

  async completeFromTurn(caller: Session, run: Run, summary: string): Promise<SessionGoal> {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.userId !== caller.userId) {
        throw new GoalError("This turn has ended.", 409)
      }
      if (!current.goal) {
        throw new GoalError("This session does not have a goal.", 404)
      }
      const goal = applyGoalCompletion(current.goal, summary)
      await clearSessionWakes(tx, current.id)
      await tx.updateSession(current.id, { goal })
      const event = await tx.appendEvent(current.id, run.id, "goal_updated", { goal, action: "complete" })
      this.publishEvent?.(current.id, event)
      return goal
    })
  }

  async statusFromTurn(caller: Session, run: Run): Promise<{ goal: SessionGoal | null; activeWakeCount: number }> {
    return this.store.withSession(caller.id, async (tx, current) => {
      const live = await tx.getRun(run.id)
      if (!live || live.sessionId !== current.id || live.finishedAt || current.userId !== caller.userId) {
        throw new GoalError("This turn has ended.", 409)
      }
      const wakes = await tx.sessionWakes({ sessionId: current.id })
      return { goal: current.goal ?? null, activeWakeCount: wakes.length }
    })
  }
}
