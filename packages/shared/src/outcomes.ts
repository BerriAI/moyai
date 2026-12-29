import { z } from "zod"

// An outcome is what a bot is for, tracked as one main number over time. Each
// bot has one. The bot picks the number and keeps it current. When the bot works
// is separate: on a schedule, on an event, or whenever someone asks. Short,
// finish-and-stop work belongs to session goals instead.
//
// Dashboards and feed posts come from before outcomes were part of the bot.
// Nothing writes them any more, but people can still read the ones they have.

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
  // Only outcomes created with a schedule have their own check-in automation.
  automationId: z.string().nullable().default(null),
  cronExpression: z.string().trim().min(1).nullable().default(null),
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
  // A count adds up work per day. A level is a reading, such as failing tests.
  kind: z.enum(["count", "level"]).default("level"),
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

/** Today's date where the bot works, so a day's count follows its owner's day. */
export function outcomeDay(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
}

/** The bot's current outcome: its newest active one. Some bots still have several from before each had one. */
export function currentOutcome<T extends Pick<Outcome, "state" | "createdAt">>(outcomes: T[]): T | undefined {
  return outcomes.filter(outcome => outcome.state === "active").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
}

const countInstruction = (metric: Pick<OutcomeMetric, "id" | "name">) =>
  `Each time you finish a piece of work that counts toward "${metric.name}" (metric id ${metric.id}), call count_metric once, with a key that names that piece of work.`

/** Added to a turn in someone else's chat with the bot. It says how to count, never what the owner is after. */
export function sharedCountPrompt(metric?: Pick<OutcomeMetric, "id" | "name" | "kind">): string | undefined {
  return metric?.kind === "count" ? countInstruction(metric) : undefined
}

/** Added to the owner's turns once the bot has an outcome. */
export function outcomePrompt(outcome: Pick<Outcome, "statement">, metric?: Pick<OutcomeMetric, "id" | "name" | "kind">): string {
  return [
    `This bot's outcome is: "${outcome.statement}".`,
    !metric ? "" : metric.kind === "count"
      ? countInstruction(metric)
      : `It is tracked as "${metric.name}" (metric id ${metric.id}). When you learn its current value while working, save it with record_metric.`,
  ].filter(Boolean).join(" ")
}

/** Added to the owner's own turns in a bot's chat while the bot has no outcome. */
export const missingOutcomePrompt = [
  "This bot has no outcome yet. Work out what it is for and one number, tracked over time, that shows it doing that job:",
  "work done per day (such as questions answered), or a level (such as failing tests).",
  "If what the owner has said makes it clear, call set_outcome and say in one line what you are tracking.",
  "If not, help with the request first, then ask one short question, once in this chat.",
  "Do not assume higher is better, do not set a target unless the owner gave one, and leave it alone if they are not interested.",
].join(" ")

// The prompt a scheduled check-in starts with, for outcomes that have their own
// schedule. The bot has no other memory of earlier check-ins, so it must read
// its own state first.
export function outcomeWakePrompt(outcome: Pick<Outcome, "id" | "statement">): string {
  return [
    `You own this outcome: "${outcome.statement}" (outcome id ${outcome.id}).`,
    "This is a scheduled check-in. You don't remember earlier check-ins, so start by calling outcome_state and read_feed, and search your knowledge if you have it.",
    "Decide how to measure the outcome and keep it measured: define_metric once, then record_metric each check-in. Mark exactly one metric as primary.",
    "Then work toward the outcome. Start sessions for real work. For a concrete task that has to finish (like getting a PR merged and deployed), start a session and give it a goal with goal_create. Message people when you're blocked. Don't spam anyone.",
  ].join("\n")
}
