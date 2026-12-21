import { randomBytes, randomUUID } from "node:crypto"
import { Cron } from "croner"
import { z } from "zod"
import { AUTOMATION_MAX_STEPS, AutomationSchema, type Automation, type AutomationRunProgress, type AutomationStep, type LiveSessionWake } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { resolveSessionDefaults } from "../session-defaults.js"

const EditableAutomationSchema = AutomationSchema.pick({
  name: true,
  botId: true,
  triggerType: true,
  cronExpression: true,
  timezone: true,
  webhookProvider: true,
  triggerFilter: true,
  prompt: true,
  steps: true,
  harnessId: true,
  blueprintId: true,
  maxConcurrency: true,
  enabled: true,
}).partial()

export type CreateAutomationInput = {
  name: string
  prompt: string
  steps?: AutomationStep[]
  botId?: string | null
  triggerType?: "cron" | "webhook"
  cronExpression?: string | null
  timezone?: string
  webhookProvider?: "slack" | "webhook" | null
  harnessId?: string
  blueprintId?: string
  maxConcurrency?: number
  enabled?: boolean
}

export type UpdateAutomationInput = Partial<CreateAutomationInput>

function serviceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

// The steps argument of create_automation and update_automation.
export const automationStepsInput = z.array(z.object({
  title: z.string().trim().min(1).max(120).describe("Short step name, e.g. 'Implement fix' or 'Owner approves'."),
  kind: z.enum(["agent", "review", "approval", "action"])
    .describe("agent: the run's agent does the work. review: a separate child session tests or reviews it. approval: wait for the owner. action: an outward step such as opening a PR or posting to Slack."),
  detail: z.string().trim().min(1).max(500).optional(),
})).max(AUTOMATION_MAX_STEPS).describe(
  "Ordered workflow steps derived from what the user asked for. Pass them whenever the request has more than one stage or a human gate, for example implement, test in a separate agent, owner approval, open the PR. Pass an empty list to remove them. Users see them as a workflow graph with each run's progress, and each run tracks them with goal_create.")

// Runs report progress through their session goal so the Automations view can
// draw where each run is. One criterion per step keeps the mapping positional.
export function workflowPrompt(auto: Pick<Automation, "prompt" | "steps">): string {
  if (!auto.steps.length) return auto.prompt
  const steps = auto.steps.map((step, index) =>
    `${index + 1}. [${step.kind}] ${step.title}${step.detail ? ` - ${step.detail}` : ""}`).join("\n")
  return `${auto.prompt}

This automation is a multi-step workflow:
${steps}

Before starting, call goal_create with exactly these step titles, in this order, as the criteria. Mark each criterion passed with evidence as you finish its step. Work through the steps in this turn until an approval step or the end: run each review step in a separate child session and wait for its result here with get_session and read_session instead of ending the turn. Automatic follow-up turns can only report progress. In one, leave the goal unchanged if it only delivers a review result you already used. If it finds the run at an approval step, call goal_update with status "blocked" again saying what the owner needs to approve; only the owner's reply passes a gate. If a review is still to start, or started but its result never came back, call goal_update with status "blocked" asking the owner to reply "continue". At an approval step, call goal_update with status "blocked" saying what the owner needs to approve, and do not continue past it until they reply. If they request changes, return to the step before the gate, rework it, and ask again.`
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

export function validateAutomationSchedule(auto: Automation): string | null {
  if (!auto.name.trim()) return "Give this automation a name."
  if (!auto.prompt.trim()) return "Add instructions for each run."
  if (auto.triggerType === "webhook") {
    return auto.webhookProvider ? null : "Choose a trigger: Slack mention or webhook."
  }
  if (!auto.cronExpression?.trim()) return "Choose when this automation should run."
  if (!isValidTimezone(auto.timezone)) return `Enter a valid IANA timezone, for example UTC or America/Los_Angeles.`
  try {
    const check = new Cron(auto.cronExpression, { timezone: auto.timezone, paused: true })
    const next = check.nextRun()
    check.stop()
    return next ? null : "This schedule has no future runs."
  } catch {
    return "Enter a valid cron expression, for example 0 9 * * 1-5."
  }
}

export class AutomationService {
  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly scheduler: AutomationScheduler,
  ) {}

  private save(auto: Automation, previous?: Automation, pauseOnly = false): Promise<Automation | null> {
    const botId = auto.botId
    if (!botId && !previous) return this.store.upsertAutomation(auto)
    return this.store.withTaskLock(botId ?? null, previous ? auto.id : null, async (tx) => {
      // The legacy timezone repair preserves the revision for pending
      // deliveries. Compare the original zone under the same lock as the edit.
      if (previous && (await tx.getAutomation(auto.id))?.timezone !== previous.timezone) return null
      if (botId && !pauseOnly) {
        const bot = await tx.getBot(botId)
        if (bot?.ownerId !== auto.ownerId) throw serviceError(404, "Bot not found")
        if (auto.enabled && !bot.enabled) {
          throw serviceError(400, "Choose an available bot.")
        }
      }
      return tx.upsertAutomation(auto, previous?.updatedAt)
    })
  }

  nextRun(auto: Automation): string | null {
    return this.scheduler.nextRun(auto.id, auto)
  }

  webhookUrl(auto: Automation): string | null {
    if (auto.triggerType !== "webhook" || auto.webhookProvider !== "webhook") return null
    return `${this.config.publicUrl.replace(/\/+$/, "")}/hooks/automations/${auto.id}`
  }

  async listForUser(ownerId: string): Promise<{
    automations: Automation[]
    schedulerTimezone: string
    nextRuns: Record<string, string | null>
    sessionWakes: LiveSessionWake[]
    runProgress: Record<string, AutomationRunProgress>
  }> {
    const [all, wakes, sessions] = await Promise.all([
      this.store.listAutomations(),
      this.store.sessionWakes({ userId: ownerId }),
      this.store.listSessions(ownerId),
    ])
    const automations = all
      .filter((auto) => auto.ownerId === ownerId)
      .map((auto) => ({ ...auto, webhookToken: null }))
    const titles = new Map(sessions.map((s) => [s.id, s.title]))
    const sessionWakes: LiveSessionWake[] = wakes
      .filter((w) => titles.has(w.sessionId))
      .map((w) => ({
        id: w.id,
        sessionId: w.sessionId,
        sessionTitle: titles.get(w.sessionId) ?? "Session",
        prompt: w.prompt,
        dueAt: w.dueAt,
        cron: w.cron,
        timezone: w.timezone,
        watch: w.watch,
        destination: w.slack ? "slack" : "session",
      }))
    const statuses = new Map(sessions.map((s) => [s.id, s.status]))
    const tracked = automations.filter((auto) => auto.steps.length && auto.lastRunSessionId && statuses.has(auto.lastRunSessionId))
    const goals = await Promise.all(tracked.map((auto) => this.store.sessionGoal(auto.lastRunSessionId!)))
    const runProgress: Record<string, AutomationRunProgress> = {}
    tracked.forEach((auto, index) => {
      const goal = goals[index]
      const criteria = goal && goal.state !== "cancelled" ? goal.criteria : []
      runProgress[auto.id] = {
        sessionId: auto.lastRunSessionId!,
        sessionStatus: statuses.get(auto.lastRunSessionId!) ?? "idle",
        goalState: goal && goal.state !== "cancelled" ? goal.state : null,
        steps: criteria.map((criterion) => criterion.status),
        titles: criteria.map((criterion) => criterion.text),
        note: goal?.note ?? "",
      }
    })
    return {
      automations,
      runProgress,
      schedulerTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nextRuns: Object.fromEntries(automations.map((auto) => [auto.id, this.scheduler.nextRun(auto.id, auto)])),
      sessionWakes,
    }
  }

  async create(
    ownerId: string,
    body: Record<string, unknown>,
    defaults?: { harnessId?: string; blueprintId?: string },
  ): Promise<Automation> {
    const now = new Date().toISOString()
    const fallbackHarness = defaults?.harnessId ?? (await resolveSessionDefaults(this.store, this.config)).harnessId
    const triggerType = body.triggerType ?? "cron"
    const webhookProvider = body.webhookProvider ?? null
    const parsed = AutomationSchema.safeParse({
      id: `auto-${randomUUID()}`,
      name: body.name,
      ownerId,
      botId: body.botId ?? null,
      triggerType,
      cronExpression: body.cronExpression ?? null,
      timezone: body.timezone ?? "UTC",
      webhookProvider,
      triggerFilter: body.triggerFilter ?? null,
      webhookToken: triggerType === "webhook" && webhookProvider === "webhook" ? randomBytes(24).toString("hex") : null,
      prompt: body.prompt,
      steps: body.steps ?? [],
      harnessId: body.harnessId ?? fallbackHarness,
      blueprintId: body.blueprintId ?? defaults?.blueprintId ?? "portable-default",
      maxConcurrency: body.maxConcurrency ?? 1,
      enabled: body.enabled ?? true,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    })
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, steps, and trigger settings.")
    }
    const auto = parsed.data
    const error = validateAutomationSchedule(auto)
    if (error) throw serviceError(400, error)
    await this.save(auto)
    if (auto.triggerType === "cron") this.scheduler.schedule(auto)
    return auto
  }

  async update(ownerId: string, id: string, body: Record<string, unknown>): Promise<Automation> {
    const current = await this.store.getAutomation(id)
    if (!current || current.ownerId !== ownerId) throw serviceError(404, "Automation not found")
    const parsed = EditableAutomationSchema.safeParse(body)
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, steps, and trigger settings.")
    }
    const revision = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString()
    const pauseOnly = parsed.data.enabled === false && Object.keys(parsed.data).length === 1
    const triggerFilter = parsed.data.triggerFilter === undefined
      ? current.triggerFilter
      : parsed.data.triggerFilter === null
        ? null
        : { ...(current.triggerFilter ?? {}), ...parsed.data.triggerFilter }
    const merged: Automation = { ...current, ...parsed.data, triggerFilter, updatedAt: revision }
    const needsToken = merged.triggerType === "webhook" && merged.webhookProvider === "webhook"
    const wasWebhook = current.triggerType === "webhook" && current.webhookProvider === "webhook"
    const auto: Automation = pauseOnly ? merged : {
      ...merged,
      webhookToken: needsToken
        ? (wasWebhook ? current.webhookToken : randomBytes(24).toString("hex"))
        : null,
    }
    const error = pauseOnly ? null : validateAutomationSchedule(auto)
    if (error) throw serviceError(400, error)
    const saved = await this.save(auto, current, pauseOnly)
    if (!saved) throw serviceError(409, "Automation changed. Refresh and try again.")
    this.scheduler.schedule(saved)
    // Disclose a newly issued credential once, never on ordinary edits.
    return needsToken && !wasWebhook ? saved : { ...saved, webhookToken: null }
  }

  async runNow(ownerId: string, id: string, teamId?: string | null): Promise<{ ok: boolean; sessionId: string | null }> {
    const auto = await this.store.getAutomation(id)
    if (!auto || auto.ownerId !== ownerId) throw serviceError(404, "Automation not found")
    const sessionId = await this.scheduler.trigger(auto, undefined, undefined, false, false, teamId)
    return { ok: Boolean(sessionId), sessionId }
  }

  async remove(ownerId: string, id: string): Promise<boolean> {
    const current = await this.store.getAutomation(id)
    if (!current || current.ownerId !== ownerId) throw serviceError(404, "Automation not found")
    const ok = await this.store.deleteAutomation(id)
    if (!this.config.temporalEnabled) await this.scheduler.syncAll()
    return ok
  }

  async cancelWake(ownerId: string, wakeId: string): Promise<boolean> {
    const wakes = await this.store.sessionWakes({ userId: ownerId })
    const target = wakes.find((w) => w.id === wakeId)
    if (!target) throw serviceError(404, "Scheduled task not found")
    await this.store.withSession(target.sessionId, async (tx) => {
      await tx.removeWake(target.sessionId, target.id)
    })
    return true
  }
}
