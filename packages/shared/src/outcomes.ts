import { z } from "zod"

// An outcome is a long-running result a bot owns. The bot decides how to
// measure it, keeps its own dashboards, and posts progress to a feed. Short,
// finish-and-stop work belongs to session goals instead.

export const OUTCOME_LIMITS = {
  statement: 2000,
  metrics: 50,
  pointsPerMetric: 1000,
  dashboards: 20,
  panelsPerDashboard: 24,
  tableRows: 100,
  postChars: 4000,
  text: 8000,
} as const

const Id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/, "Use letters, numbers, dot, dash or underscore.")
// Metrics describe a period, so dates are calendar days or timestamps.
const PointDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/, "Use YYYY-MM-DD or an ISO timestamp.")

export const OutcomeStateSchema = z.enum(["active", "paused", "done"])
export type OutcomeState = z.infer<typeof OutcomeStateSchema>

export const OutcomeSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  botId: z.string(),
  statement: z.string().trim().min(1).max(OUTCOME_LIMITS.statement),
  state: OutcomeStateSchema.default("active"),
  // The automation that wakes the bot. Null only while it is being created.
  automationId: z.string().nullable().default(null),
  cronExpression: z.string().trim().min(1),
  timezone: z.string().trim().min(1).default("UTC"),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Outcome = z.infer<typeof OutcomeSchema>

export const OutcomePointSchema = z.object({ date: PointDate, value: z.number().finite() })
export type OutcomePoint = z.infer<typeof OutcomePointSchema>

export const OutcomeMetricSchema = z.object({
  id: Id,
  name: z.string().trim().min(1).max(200),
  unit: z.string().trim().max(40).default(""),
  howComputed: z.string().trim().min(1).max(OUTCOME_LIMITS.text),
  target: z.number().finite().nullable().default(null),
  isPrimary: z.boolean().default(false),
  points: z.array(OutcomePointSchema).max(OUTCOME_LIMITS.pointsPerMetric).default([]),
  updatedAt: z.string(),
})
export type OutcomeMetric = z.infer<typeof OutcomeMetricSchema>

export const OutcomePanelSchema = z.object({
  type: z.enum(["stat", "line", "bar", "table", "note"]),
  title: z.string().trim().min(1).max(200),
  metrics: z.array(Id).max(8).optional(),
  lastN: z.number().int().min(1).max(OUTCOME_LIMITS.pointsPerMetric).optional(),
  columns: z.array(z.string().max(200)).max(12).optional(),
  rows: z.array(z.array(z.string().max(1000)).max(12)).max(OUTCOME_LIMITS.tableRows).optional(),
  text: z.string().max(OUTCOME_LIMITS.text).optional(),
})
export type OutcomePanel = z.infer<typeof OutcomePanelSchema>

export const OutcomeDashboardSchema = z.object({
  id: Id,
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(""),
  panels: z.array(OutcomePanelSchema).min(1).max(OUTCOME_LIMITS.panelsPerDashboard),
  revision: z.number().int().min(1).default(1),
  updatedAt: z.string(),
})
export type OutcomeDashboard = z.infer<typeof OutcomeDashboardSchema>

export const OutcomeDataSchema = z.object({
  metrics: z.array(OutcomeMetricSchema).default([]),
  dashboards: z.array(OutcomeDashboardSchema).default([]),
})
export type OutcomeData = z.infer<typeof OutcomeDataSchema>

export const OutcomePostKindSchema = z.enum(["update", "finding", "blocked", "win", "lesson"])
export type OutcomePostKind = z.infer<typeof OutcomePostKindSchema>

export const OutcomePostSchema = z.object({
  id: z.string(),
  outcomeId: z.string(),
  kind: OutcomePostKindSchema,
  text: z.string().trim().min(1).max(OUTCOME_LIMITS.postChars),
  metricId: z.string().nullable().default(null),
  sessionId: z.string().nullable().default(null),
  createdAt: z.string(),
})
export type OutcomePost = z.infer<typeof OutcomePostSchema>

export interface OutcomeSessionSummary {
  id: string
  title: string
  status: string
  parentSessionId: string | null
  createdAt: string
}

export interface OutcomeDetail {
  outcome: Outcome
  botName: string | null
  data: OutcomeData
  feed: OutcomePost[]
  sessions: OutcomeSessionSummary[]
  nextRunAt: string | null
}

export interface OutcomeSummary extends Outcome {
  botName: string | null
  primary: { id: string; name: string; unit: string; target: number | null; latest: OutcomePoint | null } | null
  lastPostAt: string | null
}

export function primaryMetric(data: OutcomeData): OutcomeMetric | undefined {
  return data.metrics.find(metric => metric.isPrimary) ?? data.metrics[0]
}

// Upsert points by date and keep the most recent ones within the cap.
export function mergePoints(existing: OutcomePoint[], incoming: OutcomePoint[]): OutcomePoint[] {
  const byDate = new Map(existing.map(point => [point.date, point.value]))
  for (const point of incoming) byDate.set(point.date, point.value)
  return [...byDate].sort(([a], [b]) => a.localeCompare(b))
    .slice(-OUTCOME_LIMITS.pointsPerMetric)
    .map(([date, value]) => ({ date, value }))
}

// The prompt each scheduled wake starts with. The bot has no other memory of
// earlier wakes, so it must read its own state first.
export function outcomeWakePrompt(outcome: Pick<Outcome, "id" | "statement">): string {
  return [
    `You own this outcome: "${outcome.statement}" (outcome id ${outcome.id}).`,
    "This is a scheduled check-in. You don't remember earlier check-ins, so start by calling outcome_state and read_feed, and search your knowledge if you have it.",
    "Decide how to measure the outcome and keep it measured: define_metric once, then record_metric each check-in. Mark exactly one metric as primary.",
    "Keep one to three simple dashboards current with upsert_dashboard so a person can see how it's going at a glance.",
    "Then work toward the outcome. Start sessions for real work. For a concrete task that has to finish (like getting a PR merged and deployed), start a session and give it a goal with goal_create. Message people when you're blocked. Don't spam anyone.",
    "Post to your feed with post_feed when there's something worth saying: what you did, what you're seeing, what's blocking you, or what you learned. Keep posts short and specific.",
  ].join("\n")
}
