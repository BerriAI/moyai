import { randomUUID } from "node:crypto"
import { z } from "zod"
import {
  OUTCOME_LIMITS,
  OutcomeMetricSchema,
  OutcomePointSchema,
  OutcomeSchema,
  OutcomeStateSchema,
  currentOutcome,
  mergePoints,
  outcomeDay,
  outcomeWakePrompt,
  primaryMetric,
  type Outcome,
  type OutcomeData,
  type OutcomeDetail,
  type OutcomeSummary,
  type Session,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import { isValidTimezone, type AutomationService } from "./automation-service.js"

function serviceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

export const OutcomeCreateSchema = z.object({
  statement: z.string().trim().min(1, "Describe the outcome.").max(OUTCOME_LIMITS.statement),
  botId: z.string().min(1, "Choose a bot."),
  // A check-in of its own. Most bots don't need one: they work on their own automations or when asked.
  cronExpression: z.string().trim().min(1).optional(),
  timezone: z.string().trim().min(1).refine(isValidTimezone, "Enter a valid IANA timezone, for example America/Los_Angeles.").default("UTC"),
}).strict()

export const OutcomeUpdateSchema = z.object({
  statement: z.string().trim().min(1).max(OUTCOME_LIMITS.statement),
  state: OutcomeStateSchema,
  cronExpression: z.string().trim().min(1),
  timezone: z.string().trim().min(1),
}).partial().strict()

export const DefineMetricInput = OutcomeMetricSchema.pick({
  id: true, name: true, unit: true, howComputed: true, kind: true, target: true, isPrimary: true,
}).partial({ unit: true, kind: true, target: true, isPrimary: true })
export const SetOutcomeInput = z.object({
  statement: OutcomeSchema.shape.statement,
  timezone: OutcomeCreateSchema.shape.timezone.optional(),
  metric: DefineMetricInput.omit({ isPrimary: true }),
})
export const CountMetricInput = z.object({
  key: z.string().trim().min(1).max(300),
  id: z.string().optional(),
  amount: z.number().int().min(1).max(1000).optional(),
})
export const RecordMetricInput = z.object({ id: z.string(), points: z.array(OutcomePointSchema).min(1).max(OUTCOME_LIMITS.pointsPerMetric) })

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
      cronExpression: parsed.data.cronExpression ?? null,
      timezone: parsed.data.timezone,
      createdAt: now,
      updatedAt: now,
    })
    // One bot, one outcome: checked and saved under the lock set() takes, so two requests can't both create one.
    await this.store.withTaskLock(bot.id, null, async tx => {
      if (currentOutcome((await tx.listOutcomes(ownerId)).filter(o => o.botId === bot.id))) {
        throw serviceError(409, "This bot already has an outcome. Change it in the bot's chat.")
      }
      return tx.upsertOutcome(outcome)
    })
    if (!outcome.cronExpression) return outcome
    try {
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
      return await this.store.upsertOutcome({ ...outcome, automationId: automation.id }).catch(async error => {
        await this.automations.remove(ownerId, automation.id).catch(() => undefined)
        throw error
      })
    } catch (error) {
      // The automation checks the schedule, so a bad one leaves no outcome behind.
      await this.store.deleteOutcome(outcome.id)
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
        ...(next.cronExpression && { cronExpression: next.cronExpression }),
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

  async detail(ownerId: string, id: string, sessions: Session[]): Promise<OutcomeDetail> {
    const outcome = await this.owned(ownerId, id)
    const [data, feed, bot, automation] = await Promise.all([
      this.store.getOutcomeData(id),
      this.store.listOutcomePosts(id, 100),
      this.store.getBot(outcome.botId),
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

  /** The bot's current outcome. */
  async forBot(ownerId: string, botId: string): Promise<Outcome | null> {
    return currentOutcome((await this.store.listOutcomes(ownerId)).filter(o => o.botId === botId)) ?? null
  }

  // The outcome a session of the owner's works on: the one whose schedule
  // started it (or an ancestor), otherwise the bot's current one.
  async forSession(caller: Session): Promise<Outcome | null> {
    if (!caller.botId) return null
    const outcomes = (await this.store.listOutcomes(caller.userId)).filter(o => o.botId === caller.botId)
    let session: Session | null = caller
    for (let depth = 0; session && depth < 10; depth++) {
      const match = session.automationId ? outcomes.find(o => o.automationId === session!.automationId) : undefined
      if (match) return match
      session = session.parentSessionId ? await this.store.getSession(session.parentSessionId) : null
    }
    return currentOutcome(outcomes) ?? null
  }

  /** Set what the bot is for and its main number. Changing either keeps the history of a number with the same id. */
  async set(ownerId: string, botId: string, input: z.infer<typeof SetOutcomeInput>) {
    // One bot, one outcome: two chats setting it at once must not create two.
    const outcome = await this.store.withTaskLock(botId, null, async tx => {
      const bot = await tx.getBot(botId)
      if (!bot?.enabled || bot.ownerId !== ownerId) throw serviceError(404, "Bot not found")
      const now = new Date().toISOString()
      const current = currentOutcome((await tx.listOutcomes(ownerId)).filter(o => o.botId === botId))
      const timezone = input.timezone ?? current?.timezone ?? "UTC"
      return tx.upsertOutcome(OutcomeSchema.parse(current
        ? { ...current, statement: input.statement, timezone, updatedAt: now }
        : { id: `outcome-${randomUUID()}`, ownerId, botId, statement: input.statement, timezone, createdAt: now, updatedAt: now }))
    })
    // An outcome with its own check-in repeats the statement in that automation's instructions.
    if (outcome.automationId) await this.update(ownerId, outcome.id, { statement: outcome.statement, timezone: outcome.timezone })
    await this.defineMetric(outcome, { ...input.metric, isPrimary: true })
    return outcome
  }

  /** Add finished work to today's count. Safe to call twice for the same piece of work. */
  async count(outcome: Outcome, { key, id, amount = 1 }: z.infer<typeof CountMetricInput>) {
    const day = outcomeDay(outcome.timezone)
    let result = { counted: false, day, today: 0 }
    const target = (data: OutcomeData) => {
      const metric = id ? data.metrics.find(m => m.id === id) : primaryMetric(data)
      if (!metric) throw serviceError(400, id ? `Define metric "${id}" first with define_metric.` : "This outcome has no number yet.")
      if (metric.kind !== "count") throw serviceError(400, `"${metric.id}" is a reading, not a count. Save its current value with record_metric.`)
      return metric
    }
    const data = await this.store.updateOutcomeData(outcome.id, (data, fresh) => {
      const metric = target(data)
      const today = (metric.points.find(point => point.date === day)?.value ?? 0) + (fresh ? amount : 0)
      result = { counted: fresh, day, today }
      if (!fresh) return data
      const next = { ...metric, points: mergePoints(metric.points, [{ date: day, value: today }]), updatedAt: new Date().toISOString() }
      return withData(data, { metrics: data.metrics.map(m => m.id === metric.id ? next : m) })
    }, data => `${target(data).id}:${key}`)
    return data ? result : null
  }

  async state(outcome: Outcome, recent = 12) {
    const data = await this.store.getOutcomeData(outcome.id) ?? { metrics: [], dashboards: [] }
    return {
      outcome: { id: outcome.id, statement: outcome.statement, state: outcome.state, createdAt: outcome.createdAt },
      today: outcomeDay(outcome.timezone),
      metrics: data.metrics.map(({ points, ...metric }) => ({ ...metric, pointCount: points.length, recentPoints: points.slice(-recent) })),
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
