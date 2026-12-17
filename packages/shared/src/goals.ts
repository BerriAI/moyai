import { z } from "zod"

export const DEFAULT_GOAL_MAX_TURNS = 20
export const DEFAULT_GOAL_MAX_AGE_HOURS = 24 * 7
export const DEFAULT_GOAL_MAX_NUDGES = 2

export const GoalStateSchema = z.enum([
  "active",
  "waiting",
  "blocked",
  "paused",
  "done",
  "cancelled",
])
export type GoalState = z.infer<typeof GoalStateSchema>

export const GoalCriterionStatusSchema = z.enum(["pending", "passed", "failed"])
export type GoalCriterionStatus = z.infer<typeof GoalCriterionStatusSchema>

export const GoalCriterionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  text: z.string().trim().min(1).max(500),
  status: GoalCriterionStatusSchema.default("pending"),
  evidence: z.string().trim().max(1000).optional(),
})
export type GoalCriterion = z.infer<typeof GoalCriterionSchema>

export const GoalBudgetSchema = z.object({
  maxTurns: z.number().int().min(1).max(200).default(DEFAULT_GOAL_MAX_TURNS),
  turnsUsed: z.number().int().min(0).default(0),
  maxConsecutiveNudges: z.number().int().min(0).max(10).default(DEFAULT_GOAL_MAX_NUDGES),
  consecutiveNudges: z.number().int().min(0).default(0),
  expiresAt: z.string(),
})
export type GoalBudget = z.infer<typeof GoalBudgetSchema>

export const GoalBlockerSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
  askedAt: z.string(),
})
export type GoalBlocker = z.infer<typeof GoalBlockerSchema>

export const SessionGoalSchema = z.object({
  objective: z.string().trim().min(1).max(2000),
  criteria: z.array(GoalCriterionSchema).max(30).default([]),
  state: GoalStateSchema,
  budget: GoalBudgetSchema,
  blocker: GoalBlockerSchema.optional(),
  summary: z.string().trim().max(4000).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SessionGoal = z.infer<typeof SessionGoalSchema>

export const CreateSessionGoalInputSchema = z.object({
  objective: z.string().trim().min(1).max(2000),
  criteria: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
  maxTurns: z.number().int().min(1).max(200).optional(),
  maxAgeHours: z.number().int().min(1).max(24 * 14).optional(),
  maxConsecutiveNudges: z.number().int().min(0).max(10).optional(),
  startTurn: z.boolean().default(true),
})
export type CreateSessionGoalInput = z.infer<typeof CreateSessionGoalInputSchema>

export const SessionGoalActionInputSchema = z.object({
  action: z.enum(["pause", "resume", "cancel"]),
})
export type SessionGoalActionInput = z.infer<typeof SessionGoalActionInputSchema>

export function isTerminalGoalState(state: GoalState): boolean {
  return state === "done" || state === "cancelled"
}

export function isLiveGoalState(state: GoalState): boolean {
  return state === "active" || state === "waiting"
}
