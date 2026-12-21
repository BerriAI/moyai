import { randomUUID } from "node:crypto"
import { z } from "zod"
import {
  OUTCOME_LIMITS,
  OutcomeDashboardSchema,
  OutcomeMetricSchema,
  OutcomePanelSchema,
  OutcomePointSchema,
  OutcomePostKindSchema,
  OutcomeSchema,
  OutcomeStateSchema,
  mergePoints,
  outcomeWakePrompt,
  primaryMetric,
  type Outcome,
  type OutcomeData,
  type OutcomeDetail,
  type OutcomePost,
  type OutcomeSummary,
  type Session,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { AutomationService } from "./automation-service.js"

function serviceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

export const OutcomeCreateSchema = z.object({
  statement: z.string().trim().min(1, "Describe the outcome.").max(OUTCOME_LIMITS.statement),
  botId: z.string().min(1, "Choose a bot."),
  cronExpression: z.string().trim().min(1).default("0 9 * * *"),
  timezone: z.string().trim().min(1).default("UTC"),
}).strict()

export const OutcomeUpdateSchema = z.object({
  statement: z.string().trim().min(1).max(OUTCOME_LIMITS.statement),
  state: OutcomeStateSchema,
  cronExpression: z.string().trim().min(1),
  timezone: z.string().trim().min(1),
}).partial().strict()

export const DefineMetricInput = OutcomeMetricSchema.pick({
  id: true, name: true, unit: true, howComputed: true, target: true, isPrimary: true,
}).partial({ unit: true, target: true, isPrimary: true })
export const RecordMetricInput = z.object({ id: z.string(), points: z.array(OutcomePointSchema).min(1).max(OUTCOME_LIMITS.pointsPerMetric) })
export const UpsertDashboardInput = z.object({
  id: OutcomeDashboardSchema.shape.id,
  title: OutcomeDashboardSchema.shape.title,
  description: z.string().trim().max(2000).optional(),
  panels: z.array(OutcomePanelSchema).min(1).max(OUTCOME_LIMITS.panelsPerDashboard),
})
export const PostFeedInput = z.object({
  kind: OutcomePostKindSchema,
  text: z.string().trim().min(1).max(OUTCOME_LIMITS.postChars),
  metricId: z.string().optional(),
})

const MAX_SESSIONS = 100

export class OutcomeService {
  constructor(
    private readonly store: Store,
    private readonly automations: AutomationService,
  ) {}

  private async owned(ownerId: string, id: string): Promise<Outcome> {
    const outcome = await this.store.getOutcome(id)
    if (!outcome || outcome.ownerId !== ownerId) throw serviceError(404, "Outcome not found")
    return outcome
  }

  async list(ownerId: string): Promise<OutcomeSummary[]> {
    const [outcomes, bots] = await Promise.all([this.store.listOutcomes(ownerId), this.store.listBots()])
    const names = new Map(bots.map(bot => [bot.id, bot.name]))
    return Promise.all(outcomes.map(async outcome => {
      const [data, posts] = await Promise.all([
        this.store.getOutcomeData(outcome.id),
        this.store.listOutcomePosts(outcome.id, 1),
      ])
      const metric = data ? primaryMetric(data) : undefined
      return {
        ...outcome,
        botName: names.get(outcome.botId) ?? null,
        primary: metric ? {
          id: metric.id, name: metric.name, unit: metric.unit, target: metric.target,
          latest: metric.points.at(-1) ?? null,
        } : null,
        lastPostAt: posts[0]?.createdAt ?? null,
      }
    }))
  }

  async create(ownerId: string, body: unknown): Promise<Outcome> {
    const parsed = OutcomeCreateSchema.safeParse(body)
    if (!parsed.success) throw serviceError(400, parsed.error.issues[0]?.message ?? "Check the outcome.")
    const bot = await this.store.getBot(parsed.data.botId)
    if (!bot || bot.ownerId !== ownerId) throw serviceError(404, "Bot not found")
    if (!bot.enabled) throw serviceError(400, "Choose an available bot.")
    const now = new Date().toISOString()
    const outcome = OutcomeSchema.parse({
      id: `outcome-${randomUUID()}`,
      ownerId,
      botId: bot.id,
      statement: parsed.data.statement,
      state: "active",
      automationId: null,
      cronExpression: parsed.data.cronExpression,
      timezone: parsed.data.timezone,
      createdAt: now,
      updatedAt: now,
    })
    // The automation validates the schedule, so create it before the outcome.
    const automation = await this.automations.create(ownerId, {
      name: `Outcome: ${outcome.statement.slice(0, 80)}`,
      botId: bot.id,
      triggerType: "cron",
      cronExpression: outcome.cronExpression,
      timezone: outcome.timezone,
      prompt: outcomeWakePrompt(outcome),
      harnessId: bot.harnessId,
      blueprintId: bot.blueprintId,
      enabled: true,
    })
    try {
      return await this.store.upsertOutcome({ ...outcome, automationId: automation.id })
    } catch (error) {
      await this.automations.remove(ownerId, automation.id).catch(() => undefined)
      throw error
    }
  }

  async update(ownerId: string, id: string, body: unknown): Promise<Outcome> {
    const current = await this.owned(ownerId, id)
    const parsed = OutcomeUpdateSchema.safeParse(body)
    if (!parsed.success) throw serviceError(400, parsed.error.issues[0]?.message ?? "Check the outcome.")
    const next: Outcome = { ...current, ...parsed.data, updatedAt: new Date().toISOString() }
    if (next.automationId) {
      await this.automations.update(ownerId, next.automationId, {
        name: `Outcome: ${next.statement.slice(0, 80)}`,
        prompt: outcomeWakePrompt(next),
        cronExpression: next.cronExpression,
        timezone: next.timezone,
        enabled: next.state === "active",
      })
    }
    return this.store.upsertOutcome(next)
  }

  async remove(ownerId: string, id: string): Promise<void> {
    const outcome = await this.owned(ownerId, id)
    if (outcome.automationId) {
      await this.automations.remove(ownerId, outcome.automationId).catch((error: { statusCode?: number }) => {
        if (error?.statusCode !== 404) throw error
      })
    }
    await this.store.deleteOutcome(id)
  }

  async runNow(ownerId: string, id: string, teamId?: string | null) {
    const outcome = await this.owned(ownerId, id)
    if (!outcome.automationId) throw serviceError(409, "This outcome has no schedule.")
    return this.automations.runNow(ownerId, outcome.automationId, teamId)
  }

  async detail(ownerId: string, id: string): Promise<OutcomeDetail> {
    const outcome = await this.owned(ownerId, id)
    const [data, feed, bot, sessions, automation] = await Promise.all([
      this.store.getOutcomeData(id),
      this.store.listOutcomePosts(id, 100),
      this.store.getBot(outcome.botId),
      this.store.listSessions(ownerId),
      outcome.automationId ? this.store.getAutomation(outcome.automationId) : null,
    ])
    return {
      outcome,
      botName: bot?.name ?? null,
      data: data ?? { metrics: [], dashboards: [] },
      feed,
      sessions: outcomeSessions(outcome, sessions),
      nextRunAt: automation && outcome.state === "active" ? this.automations.nextRun(automation) : null,
    }
  }

  // The outcome a session works on: the one whose schedule started it (or an
  // ancestor), otherwise the bot's only active outcome for this owner.
  async forSession(caller: Session): Promise<Outcome | null> {
    if (!caller.botId) return null
    const outcomes = (await this.store.listOutcomes(caller.userId)).filter(o => o.botId === caller.botId)
    let session: Session | null = caller
    for (let depth = 0; session && depth < 10; depth++) {
      const match = session.automationId ? outcomes.find(o => o.automationId === session!.automationId) : undefined
      if (match) return match
      session = session.parentSessionId ? await this.store.getSession(session.parentSessionId) : null
    }
    const active = outcomes.filter(o => o.state === "active")
    return active.length === 1 ? active[0] : null
  }

  async state(outcome: Outcome, recent = 12) {
    const data = await this.store.getOutcomeData(outcome.id) ?? { metrics: [], dashboards: [] }
    return {
      outcome: { id: outcome.id, statement: outcome.statement, state: outcome.state, createdAt: outcome.createdAt },
      today: new Date().toISOString().slice(0, 10),
      metrics: data.metrics.map(({ points, ...metric }) => ({ ...metric, pointCount: points.length, recentPoints: points.slice(-recent) })),
      dashboards: data.dashboards.map(d => ({ id: d.id, title: d.title, revision: d.revision, updatedAt: d.updatedAt, panels: d.panels.map(p => `${p.type}: ${p.title}`) })),
    }
  }

  async defineMetric(outcome: Outcome, input: z.infer<typeof DefineMetricInput>) {
    const now = new Date().toISOString()
    return this.store.updateOutcomeData(outcome.id, data => {
      const current = data.metrics.find(m => m.id === input.id)
      if (!current && data.metrics.length >= OUTCOME_LIMITS.metrics) throw serviceError(400, `An outcome can have at most ${OUTCOME_LIMITS.metrics} metrics.`)
      const metric = OutcomeMetricSchema.parse({ ...current, ...input, points: current?.points ?? [], updatedAt: now })
      const metrics = data.metrics.filter(m => m.id !== input.id)
        // Exactly one primary metric keeps the headline number unambiguous.
        .map(m => metric.isPrimary ? { ...m, isPrimary: false } : m)
      return withData(data, { metrics: [...metrics, metric] })
    })
  }

  async recordMetric(outcome: Outcome, input: z.infer<typeof RecordMetricInput>) {
    const now = new Date().toISOString()
    let count = 0
    const data = await this.store.updateOutcomeData(outcome.id, data => {
      const metric = data.metrics.find(m => m.id === input.id)
      if (!metric) throw serviceError(400, `Define metric "${input.id}" first with define_metric.`)
      const points = mergePoints(metric.points, input.points)
      count = points.length
      return withData(data, { metrics: data.metrics.map(m => m.id === metric.id ? { ...m, points, updatedAt: now } : m) })
    })
    return data ? { ok: true, points: count } : null
  }

  async upsertDashboard(outcome: Outcome, input: z.infer<typeof UpsertDashboardInput>) {
    const now = new Date().toISOString()
    let revision = 1
    const data = await this.store.updateOutcomeData(outcome.id, data => {
      const current = data.dashboards.find(d => d.id === input.id)
      if (!current && data.dashboards.length >= OUTCOME_LIMITS.dashboards) throw serviceError(400, `An outcome can have at most ${OUTCOME_LIMITS.dashboards} dashboards.`)
      const known = new Set(data.metrics.map(m => m.id))
      const missing = input.panels.flatMap(p => p.metrics ?? []).filter(id => !known.has(id))
      if (missing.length) throw serviceError(400, `Unknown metrics: ${[...new Set(missing)].join(", ")}. Define them first.`)
      revision = (current?.revision ?? 0) + 1
      const dashboard = OutcomeDashboardSchema.parse({ ...input, description: input.description ?? current?.description ?? "", revision, updatedAt: now })
      return withData(data, { dashboards: [...data.dashboards.filter(d => d.id !== input.id), dashboard] })
    })
    return data ? { ok: true, revision } : null
  }

  async post(outcome: Outcome, input: z.infer<typeof PostFeedInput>, sessionId: string | null): Promise<OutcomePost> {
    return this.store.addOutcomePost({
      id: `post-${randomUUID()}`,
      outcomeId: outcome.id,
      kind: input.kind,
      text: input.text,
      metricId: input.metricId ?? null,
      sessionId,
      createdAt: new Date().toISOString(),
    })
  }
}

function withData(data: OutcomeData, patch: Partial<OutcomeData>): OutcomeData {
  return { ...data, ...patch }
}

// Sessions started by the outcome's schedule, plus everything they spawned.
export function outcomeSessions(outcome: Outcome, sessions: Session[]) {
  if (!outcome.automationId) return []
  const members = new Set(sessions.filter(s => s.automationId === outcome.automationId).map(s => s.id))
  let grew = true
  while (grew) {
    grew = false
    for (const s of sessions) {
      if (s.parentSessionId && members.has(s.parentSessionId) && !members.has(s.id)) { members.add(s.id); grew = true }
    }
  }
  return sessions.filter(s => members.has(s.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_SESSIONS)
    .map(s => ({ id: s.id, title: s.title, status: s.status, parentSessionId: s.parentSessionId ?? null, createdAt: s.createdAt }))
}
