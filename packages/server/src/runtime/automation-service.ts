import { randomBytes, randomUUID } from "node:crypto"
import { Cron } from "croner"
import { AutomationSchema, DEFAULT_HARNESSES, type Automation, type LiveSessionWake, type RunStatus, type Session } from "@moyai/shared"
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
  conditionScript: true,
  harnessId: true,
  modelId: true,
  blueprintId: true,
  maxConcurrency: true,
  enabled: true,
}).partial()

export type CreateAutomationInput = {
  name: string
  prompt: string
  conditionScript?: string | null
  botId?: string | null
  triggerType?: "cron" | "webhook"
  cronExpression?: string | null
  timezone?: string
  webhookProvider?: "slack" | "webhook" | "github" | null
  harnessId?: string
  modelId?: string | null
  blueprintId?: string
  maxConcurrency?: number
  enabled?: boolean
}

export type UpdateAutomationInput = Partial<CreateAutomationInput>

const GITHUB_BOT_REQUIRED = "GitHub event triggers need a bot whose GitHub identity is the Moyai GitHub App."

function serviceError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

// Blank or absent means no condition. Any other non-string is left for the
// schema to reject, so a malformed condition never silently stores no gate.
function normalizedCondition(value: unknown): unknown {
  if (value === undefined || value === null) return null
  return typeof value === "string" && !value.trim() ? null : value
}

// Only a harness picked in this request is checked, so an automation whose saved
// harness has since gone can still be edited or paused.
function assertKnownHarness(id: unknown) {
  if (id != null && !DEFAULT_HARNESSES.some(harness => harness.id === id)) throw serviceError(400, "Choose an available harness.")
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
    if (!auto.webhookProvider) return "Choose a trigger: Slack mention, webhook or GitHub event."
    if (auto.webhookProvider === "github" && !auto.triggerFilter?.repository) {
      return "Choose the GitHub repository, as owner/name, whose events start this automation."
    }
    return null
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
    // A GitHub event run has no human principal, so only a bot acting as the
    // Moyai GitHub App gets GitHub tools. Refuse triggers that could never act.
    const github = auto.triggerType === "webhook" && auto.webhookProvider === "github"
    if (github && !pauseOnly && !botId) throw serviceError(400, GITHUB_BOT_REQUIRED)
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
        if (github && bot.githubIdentity !== "app") throw serviceError(400, GITHUB_BOT_REQUIRED)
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

  async listForUser(ownerId: string, sessions: Pick<Session, "id" | "title">[], hidden = new Set<string>()): Promise<{
    automations: Automation[]
    schedulerTimezone: string
    nextRuns: Record<string, string | null>
    sessionWakes: LiveSessionWake[]
  }> {
    const [all, wakes] = await Promise.all([
      this.store.listAutomations(),
      this.store.sessionWakes({ userId: ownerId }),
    ])
    const automations = all
      .filter((auto) => auto.ownerId === ownerId && !(auto.botId && hidden.has(auto.botId)))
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
    assertKnownHarness(body.harnessId)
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
      conditionScript: normalizedCondition(body.conditionScript),
      harnessId: body.harnessId ?? fallbackHarness,
      modelId: body.modelId ?? null,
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
    const parsed = EditableAutomationSchema.safeParse(body)
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, and trigger settings.")
    }
    if (parsed.data.harnessId !== current.harnessId) assertKnownHarness(parsed.data.harnessId)
    const revision = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString()
    const pauseOnly = parsed.data.enabled === false && Object.keys(parsed.data).length === 1
    // A GitHub filter, or a filter sent with a new trigger kind, replaces the old one
    // outright so a cleared event list or another trigger's filter cannot linger.
    const provider = parsed.data.webhookProvider === undefined ? current.webhookProvider : parsed.data.webhookProvider
    const replaceFilter = provider === "github" || provider !== current.webhookProvider
    const triggerFilter = parsed.data.triggerFilter === undefined
      ? (provider === current.webhookProvider ? current.triggerFilter : null)
      : parsed.data.triggerFilter === null || replaceFilter
        ? parsed.data.triggerFilter
        : { ...(current.triggerFilter ?? {}), ...parsed.data.triggerFilter }
    const merged: Automation = {
      ...current, ...parsed.data, triggerFilter, updatedAt: revision,
      conditionScript: parsed.data.conditionScript === undefined
        ? current.conditionScript : parsed.data.conditionScript?.trim() ? parsed.data.conditionScript : null,
    }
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

  /** How each run went, limited to the sessions this request may list. */
  async runStatuses(ownerId: string, id: string, sessions: Pick<Session, "id">[]): Promise<Record<string, RunStatus>> {
    const auto = await this.store.getAutomation(id)
    if (!auto || auto.ownerId !== ownerId) throw serviceError(404, "Automation not found")
    const visible = new Set(sessions.map(session => session.id))
    return Object.fromEntries(Object.entries(await this.store.automationRunStatuses(id)).filter(([sessionId]) => visible.has(sessionId)))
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
