import { randomBytes, randomUUID } from "node:crypto"
import { Cron } from "croner"
import { z } from "zod"
import { AutomationSchema, SkillName, type Automation, type BotMcpAccess, type LiveSessionWake, type SkillRef } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { SkillsHub } from "../gateway/skills.js"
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
  mcpAccess: true,
  harnessId: true,
  blueprintId: true,
  maxConcurrency: true,
  enabled: true,
}).partial()

// Callers pick skills by hub name; the service pins each one to its current revision.
const SkillNamesInput = z.array(SkillName).max(20).nullish()

export type CreateAutomationInput = {
  name: string
  prompt: string
  botId?: string | null
  triggerType?: "cron" | "webhook"
  cronExpression?: string | null
  timezone?: string
  webhookProvider?: "slack" | "webhook" | null
  mcpAccess?: BotMcpAccess | null
  skills?: string[] | null
  harnessId?: string
  blueprintId?: string
  maxConcurrency?: number
  enabled?: boolean
}

export type UpdateAutomationInput = Partial<CreateAutomationInput>

function serviceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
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
    private readonly skills?: SkillsHub,
  ) {}

  // undefined keeps the saved selection; null or [] clears it.
  private async pinSkills(ownerId: string, input: unknown): Promise<SkillRef[] | undefined> {
    const names = SkillNamesInput.parse(input)
    if (names === undefined) return undefined
    if (!names?.length) return []
    if (!this.skills) throw serviceError(403, "Sign in with a linked LiteLLM account to use skills.")
    return this.skills.pin(ownerId, names)
  }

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
    return {
      automations,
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
      mcpAccess: body.mcpAccess ?? null,
      skills: await this.pinSkills(ownerId, body.skills) ?? [],
      harnessId: body.harnessId ?? fallbackHarness,
      blueprintId: body.blueprintId ?? defaults?.blueprintId ?? "portable-default",
      maxConcurrency: body.maxConcurrency ?? 1,
      enabled: body.enabled ?? true,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    })
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, and trigger settings.")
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
    const { skills: skillNames, ...rest } = body
    const parsed = EditableAutomationSchema.safeParse(rest)
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, and trigger settings.")
    }
    const skills = await this.pinSkills(ownerId, skillNames)
    const revision = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString()
    const pauseOnly = parsed.data.enabled === false && Object.keys(parsed.data).length === 1
    const triggerFilter = parsed.data.triggerFilter === undefined
      ? current.triggerFilter
      : parsed.data.triggerFilter === null
        ? null
        : { ...(current.triggerFilter ?? {}), ...parsed.data.triggerFilter }
    const merged: Automation = { ...current, ...parsed.data, ...(skills !== undefined && { skills }), triggerFilter, updatedAt: revision }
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
    return saved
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
