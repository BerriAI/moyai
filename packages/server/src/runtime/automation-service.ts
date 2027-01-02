import { randomBytes, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { Cron } from "croner"
import { AutomationSchema, AutomationVisibility, DEFAULT_HARNESSES, SharedOrganizationId, SharedTeamIds, type Automation, type BotReach, type LiveSessionWake, type RunStatus, type Session } from "@moyai/shared"
import { findDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { botSecretsKey } from "../credentials/personal-secrets.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { resolveSessionDefaults } from "../session-defaults.js"
import { BotPolicy } from "./bot-policy.js"
import { groupIdsOf, sharedWithGroups, shareRefusal, type GroupIds } from "./sharing-groups.js"
import { titleLine } from "./tasks.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { botStore } from "../plugins/bots/store.js"

const NOT_LENT = "This automation runs with someone else’s bot, and that bot isn’t set up for others to change its work. Its owner can allow it by choosing the bot’s connectors and setting its GitHub to the Moyai GitHub App. To run this with your own access, choose Moyai or one of your bots under Run with."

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
  reasoningEffort: true,
  blueprintId: true,
  maxConcurrency: true,
  enabled: true,
}).partial().extend({
  visibility: AutomationVisibility.optional(),
  // Sent with visibility: the teams for "team", the organization for "organization".
  teamIds: SharedTeamIds.optional(),
  organizationId: SharedOrganizationId.optional(),
  // Run it with the saving person's access without changing what it does.
  takeOver: z.literal(true).optional(),
  // The version the person was editing, so two people cannot silently undo each other.
  expectedUpdatedAt: z.string().optional(),
})

// Everything that decides what a run reads, executes or reaches. The name,
// schedule, concurrency and pause switch only decide when the same work happens.
function runContent(auto: Automation) {
  const { prompt, conditionScript, botId, triggerType, webhookProvider, triggerFilter, harnessId, modelId, reasoningEffort, blueprintId } = auto
  return {
    prompt: prompt.trim(), conditionScript: conditionScript?.trim() || null,
    botId, triggerType, webhookProvider, triggerFilter, harnessId, modelId, reasoningEffort, blueprintId,
  }
}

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
  reasoningEffort?: Automation["reasoningEffort"]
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

// An error can quote what the run was reading with its owner's access.
function shownTo(auto: Automation, userId: string): Automation {
  return auto.ownerId === userId ? auto : { ...auto, lastRunSessionId: null, lastRunError: null, lastStartError: null }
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

  private save(auto: Automation, previous?: Automation, pauseOnly = false, lent = false): Promise<Automation | null> {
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
        const bot = await botStore(tx).getBot(botId)
        if (bot?.ownerId !== auto.ownerId) throw serviceError(404, "Bot not found")
        // Its owner may have changed the bot since this edit was allowed.
        if (lent && !BotPolicy.lends(bot)) throw serviceError(403, NOT_LENT)
        if (auto.enabled && !bot.enabled) {
          throw serviceError(400, "Choose an available bot.")
        }
        if (github && bot.githubIdentity !== "app") throw serviceError(400, GITHUB_BOT_REQUIRED)
      }
      return tx.upsertAutomation(auto, previous?.updatedAt)
    })
  }

  /** What each listed automation's runs reach through its bot. Others learn it only where they may use it. */
  private async botReach(automations: Automation[], userId: string): Promise<Record<string, BotReach>> {
    const ids = [...new Set(automations.flatMap((auto) => auto.botId ? [auto.botId] : []))]
    return Object.fromEntries((await Promise.all(ids.map(async (id): Promise<[string, BotReach][]> => {
      const bot = await botStore(this.store).getBot(id)
      if (!bot) return []
      const lends = BotPolicy.lends(bot)
      if (!lends && bot.ownerId !== userId) return [[id, { lends }]]
      return [[id, {
        lends, github: bot.githubIdentity ?? "owner", secrets: await this.store.getGatewayGrant(botSecretsKey(id)) !== null,
        tools: Array.isArray(bot.mcpAccess) ? bot.mcpAccess.flatMap((entry) => entry.tools) : "all",
      }]]
    }))).flat())
  }

  /** What this person may do with an automation: manage it, edit and run it, or nothing. */
  private async access(auto: Automation, userId: string, groups: () => Promise<GroupIds>): Promise<"manage" | "edit" | null> {
    if (auto.ownerId === userId) return "manage"
    const manages = auto.sharedBy === userId
    if (auto.visibility === "private" && !manages) return null
    // Someone who left those teams or that organization leaves the automation behind with them.
    if (!sharedWithGroups(auto, await groups())) return null
    // Nobody but its owner may learn of an incognito bot, whatever was shared before.
    if (auto.botId && (await botStore(this.store).getBot(auto.botId))?.incognito) return null
    return manages ? "manage" : "edit"
  }

  private async reachable(id: string, userId: string, teamId: string | null) {
    const auto = await this.store.getAutomation(id)
    const access = auto && await this.access(auto, userId, () => groupIdsOf(this.store, userId, teamId))
    if (!auto || !access) throw serviceError(404, "Automation not found")
    return { auto, access }
  }

  nextRun(auto: Automation): string | null {
    return this.scheduler.nextRun(auto.id, auto)
  }

  webhookUrl(auto: Automation): string | null {
    if (auto.triggerType !== "webhook" || auto.webhookProvider !== "webhook") return null
    return `${this.config.publicUrl.replace(/\/+$/, "")}/hooks/automations/${auto.id}`
  }

  async listForUser(userId: string, sessions: Pick<Session, "id" | "title">[], hidden = new Set<string>(), teamId: string | null = null): Promise<{
    automations: Automation[]
    /** Names for the people on shared automations, by user ID. */
    people: Record<string, string>
    /** What runs can reach through each bot, by bot ID. */
    botReach: Record<string, BotReach>
    schedulerTimezone: string
    nextRuns: Record<string, string | null>
    sessionWakes: LiveSessionWake[]
  }> {
    const [all, wakes] = await Promise.all([
      this.store.listAutomations(),
      this.store.sessionWakes({ userId }),
    ])
    let found: Promise<GroupIds> | undefined
    const groups = () => found ??= groupIdsOf(this.store, userId, teamId)
    const access = await Promise.all(all.map((auto) => this.access(auto, userId, groups)))
    const automations = all
      .filter((auto, index) => access[index] && !(auto.botId && hidden.has(auto.botId)))
      .map((auto) => ({ ...shownTo(auto, userId), webhookToken: null }))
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
    const others = new Set(automations.flatMap((auto) => auto.visibility === "private" && auto.ownerId === userId ? [] : [auto.ownerId, auto.sharedBy ?? auto.ownerId, auto.editedBy ?? auto.ownerId]))
    const people = Object.fromEntries((await Promise.all([...others].map(async (id) => {
      const person = await findDirectoryUser(this.store, id)
      return person ? [[id, person.name || person.email]] : []
    }))).flat())
    return {
      automations,
      people,
      botReach: await this.botReach(automations, userId),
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
      reasoningEffort: body.reasoningEffort ?? null,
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
    const auto = { ...parsed.data, name: titleLine(parsed.data.name) }
    const error = validateAutomationSchedule(auto)
    if (error) throw serviceError(400, error)
    await this.save(auto)
    if (auto.triggerType === "cron") this.scheduler.schedule(auto)
    return auto
  }

  private async assertShareable(auto: Automation, previous: Automation, userId: string, teamId: string | null) {
    const refused = await shareRefusal(this.store, { id: userId, teamId }, auto, previous.visibility === "private" ? undefined : previous)
    if (refused) throw serviceError(400, refused)
    if (auto.botId && (await botStore(this.store).getBot(auto.botId))?.incognito) {
      throw serviceError(400, "Only you can use an incognito bot, so its automations can’t be shared.")
    }
    // The outcome rewrites this automation's instructions, which must stay its owner's.
    if ((await outcomeStore(this.store).listOutcomes(auto.ownerId)).some((outcome) => outcome.automationId === auto.id)) {
      throw serviceError(400, "This automation belongs to a bot’s outcome and can’t be shared.")
    }
  }

  async update(userId: string, id: string, body: Record<string, unknown>, teamId: string | null = null): Promise<Automation> {
    const { auto: current, access } = await this.reachable(id, userId, teamId)
    const parsed = EditableAutomationSchema.safeParse(body)
    if (!parsed.success) {
      throw serviceError(400, "Check the automation name, instructions, and trigger settings.")
    }
    const { visibility, teamIds, organizationId, takeOver, expectedUpdatedAt, ...patch } = parsed.data
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt) {
      throw serviceError(409, "This automation changed while you were editing. Close this and open it again to see the latest version.")
    }
    if (visibility === undefined && (teamIds !== undefined || organizationId !== undefined)) {
      throw serviceError(400, "Send visibility with the teams or organization to share with.")
    }
    if (visibility !== undefined && access !== "manage") {
      throw serviceError(403, "Only the person who shared this automation, or the one it runs as, can change who it’s shared with.")
    }
    if (parsed.data.harnessId !== current.harnessId) assertKnownHarness(parsed.data.harnessId)
    const revision = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString()
    const pauseOnly = patch.enabled === false && Object.keys(patch).length === 1 && visibility === undefined && !takeOver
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
      ...current, ...patch, triggerFilter, updatedAt: revision,
      conditionScript: parsed.data.conditionScript === undefined
        ? current.conditionScript : parsed.data.conditionScript?.trim() ? parsed.data.conditionScript : null,
    }
    if (patch.name !== undefined) merged.name = titleLine(patch.name)
    if (visibility !== undefined) {
      merged.visibility = visibility
      // Private by the person it runs as means theirs alone. The person who shared it keeps
      // their say when they are the one who stops sharing, while they are in the groups it had.
      if (visibility !== "private" || current.ownerId === userId) {
        merged.teamIds = visibility === "team" ? [...new Set(teamIds ?? [])] : []
        merged.organizationId = visibility === "organization" ? organizationId ?? null : null
        // Whoever last chose the audience answers for it, so an earlier sharer cannot regain control.
        merged.sharedBy = visibility === "private" ? null : userId
      }
      if (visibility !== "private") await this.assertShareable(merged, current, userId, teamId)
    }
    const others = current.ownerId !== userId
    // A bot its owner set up to be lent holds only what they chose, so others may
    // change the work and leave it running as before.
    const bot = others && !takeOver && merged.botId === current.botId && current.botId ? await botStore(this.store).getBot(current.botId) : null
    const lends = bot?.ownerId === current.ownerId && BotPolicy.lends(bot)
    // The bot brings its own, and these would apply again if its owner stopped using it.
    if (lends) Object.assign(merged, { harnessId: current.harnessId, modelId: current.modelId, reasoningEffort: current.reasoningEffort, blueprintId: current.blueprintId })
    const changed = !isDeepStrictEqual(runContent(current), runContent(merged))
    const lent = lends && changed
    // Otherwise runs hold ownerId's secrets, GitHub and Slack. Whoever decides what a run
    // does must be the person it runs as, or an edit could borrow that access.
    const handover = others && !lent && (takeOver === true || changed)
    if (others && !changed) {
      // Only whitespace differs, and bash reads some of it as part of a command.
      merged.prompt = current.prompt
      merged.conditionScript = current.conditionScript
    }
    if (handover) {
      if (merged.botId && (await botStore(this.store).getBot(merged.botId))?.ownerId !== userId) {
        throw serviceError(403, merged.botId === current.botId && !takeOver ? NOT_LENT
          : "To run this with your own access, choose Moyai or one of your bots under Run with.")
      }
      // Everything else in it comes along too, such as a condition script someone just added.
      if (expectedUpdatedAt === undefined) {
        throw serviceError(400, "This change makes later runs use your access. Read the automation’s current version, then send its updatedAt as expectedUpdatedAt.")
      }
      merged.ownerId = userId
      merged.editedBy = null
    } else if (lent) {
      if (expectedUpdatedAt === undefined) {
        throw serviceError(400, "Read the automation’s current version, then send its updatedAt as expectedUpdatedAt.")
      }
      merged.editedBy = userId
    } else if (!others && current.editedBy) {
      const moved = merged.botId !== current.botId
      if (moved && expectedUpdatedAt === undefined) {
        throw serviceError(400, "Someone else last changed what this does. Read the automation’s current version, then send its updatedAt as expectedUpdatedAt to run it with something else.")
      }
      // They saved the version they were shown, so the work is theirs again.
      if (expectedUpdatedAt !== undefined && (moved || patch.prompt !== undefined)) merged.editedBy = null
    }
    const needsToken = merged.triggerType === "webhook" && merged.webhookProvider === "webhook"
    const wasWebhook = current.triggerType === "webhook" && current.webhookProvider === "webhook"
    // Only the person it runs as is ever shown the token, and a webhook nobody holds the token for can't be called.
    if (lent && needsToken && !wasWebhook) {
      throw serviceError(403, "Only the person this runs as can turn on its webhook, because only they are shown its token. Choose a schedule or a GitHub event, or ask them.")
    }
    const auto: Automation = pauseOnly ? merged : {
      ...merged,
      webhookToken: needsToken
        // Holders of the old token could send tasks to the new person's access.
        ? (wasWebhook && !handover ? current.webhookToken : randomBytes(24).toString("hex"))
        : null,
    }
    const error = pauseOnly ? null : validateAutomationSchedule(auto)
    if (error) throw serviceError(400, error)
    const saved = await this.save(auto, current, pauseOnly, lent)
    if (!saved) throw serviceError(409, "Automation changed. Refresh and try again.")
    this.scheduler.schedule(saved)
    // Disclose a newly issued credential once, never on ordinary edits.
    return needsToken && (!wasWebhook || handover) ? saved : { ...shownTo(saved, userId), webhookToken: null }
  }

  /** How each run went, limited to the sessions this request may list. */
  async runStatuses(userId: string, id: string, sessions: Pick<Session, "id">[], teamId: string | null = null): Promise<Record<string, RunStatus>> {
    await this.reachable(id, userId, teamId)
    const visible = new Set(sessions.map(session => session.id))
    return Object.fromEntries(Object.entries(await this.store.automationRunStatuses(id)).filter(([sessionId]) => visible.has(sessionId)))
  }

  async runNow(userId: string, id: string, teamId?: string | null): Promise<{ ok: boolean; sessionId: string | null }> {
    const { auto } = await this.reachable(id, userId, teamId ?? null)
    const start = () => this.scheduler.trigger(auto, undefined, undefined, false, false, teamId)
    if (auto.ownerId === userId) {
      const sessionId = await start()
      return { ok: Boolean(sessionId), sessionId }
    }
    const owner = await findDirectoryUser(this.store, auto.ownerId)
    if (owner ? owner.disabled : usesDirectory(this.config)) {
      throw serviceError(409, `The person this runs as no longer has an active account. ${auto.botId ? "Choose Moyai or one of your bots under Run with" : "Choose Run with my access"} to run it as yourself.`)
    }
    // The session and any error are the owner's, as in shownTo.
    const sessionId = await start().catch(() => { throw serviceError(409, "This automation could not start. The person it runs as can see why.") })
    return { ok: Boolean(sessionId), sessionId: null }
  }

  async remove(userId: string, id: string, teamId: string | null = null): Promise<boolean> {
    const { access } = await this.reachable(id, userId, teamId)
    if (access !== "manage") throw serviceError(403, "Only the person who shared this automation, or the one it runs as, can remove it.")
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
