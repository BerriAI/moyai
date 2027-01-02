import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import type { SkillsHub } from "../gateway/skills.js"
import {
  ArtifactPublication, BotSchema, canEditBot, Mentions, PreviewPublication, sharedBot, UploadIds,
  type Bot, type BotActivity, type BotWorkOutput, type Session,
} from "@moyai/shared"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { groupPullRequestSummaries, type Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { chatSettings, taskError } from "../runtime/tasks.js"
import { botSecretsKey } from "../credentials/personal-secrets.js"
import { groupIdsOf, shareRefusal, sharingGroups } from "../runtime/sharing-groups.js"
import { applyEdit, canShareWithTeam, canUseBot, changeChatAccess, searchPeople } from "../runtime/bot-access.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { requestSessions } from "../runtime/incognito.js"
import { findDirectoryUser } from "../auth/accounts.js"
import { actingUser, getRequestUser, type AuthUser } from "../auth/auth.js"
import { resolveSessionDefaults } from "../session-defaults.js"
import { readHarnessPolicy } from "../harness-policy.js"
import { Email } from "./auth.js"
import { SecretChange } from "./credentials.js"
import { botStore } from "../plugins/bots/store.js"

const GeneralSettings = BotSchema.pick({
  name: true,
  description: true,
  avatarIcon: true,
  avatarColor: true,
  systemPrompt: true,
}).partial().strict()

// Pausing carries no text, so an editor's choice applies to the owner's schedules at once.
const MemberSettings = GeneralSettings.extend({ schedulePaused: z.boolean().optional() }).strict()

const BotUpdateSchema = GeneralSettings.merge(BotSchema.pick({
  harnessId: true,
  blueprintId: true,
  modelId: true,
  maxChildSessions: true,
  githubIdentity: true,
  schedulePaused: true,
  enabled: true,
  visibility: true,
  sharedTeamIds: true,
  sharedOrganizationId: true,
  incognito: true,
  mcpAccess: true,
}).partial()).extend({
  expectedUpdatedAt: z.string().optional(),
  expectedWorkspaceEdit: z.string().optional(),
  workspaceEdit: z.null().optional(),
  chatAccess: z.union([
    z.object({ addEmail: Email }).strict(),
    z.object({ removeUserId: z.string().min(1) }).strict(),
    z.object({ removeEveryone: z.literal(true) }).strict(),
  ]).optional(),
}).strict()

const DelegationSchema = z.object({
  mentions: Mentions.optional(),
  prompt: z.string().trim().min(1, "Enter a task for this bot."),
  parentSessionId: z.string().min(1).optional(),
  operationKey: z.string().min(1).max(256).optional(),
  uploadIds: UploadIds,
})

const sharesGroups = (visibility: unknown) => visibility === "groups" || visibility === "groups_edit"
const groupShare = (bot: Bot) => ({ teamIds: bot.sharedTeamIds ?? [], organizationId: bot.sharedOrganizationId ?? null })

const RESULT_CHARS = 280
const MAX_OUTPUTS = 6

/** The opening paragraph of an answer, without Markdown, short enough for a list. */
export function resultSummary(answer: string) {
  const paragraph = answer.replace(/^(`{3,}|~{3,})[\s\S]*?(^\1|$(?![\s\S]))/gm, "").split(/\n\s*\n/)
    .map(block => block.split("\n").filter(line => !/^\s*(#{1,6}\s|\||([-*_]\s*){3,}$)/.test(line)).join(" ").trim())
    .find(Boolean) ?? ""
  const text = paragraph
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)(.+?)\1/g, "$2")
    .replace(/^([-*+]|\d+\.|>)\s+/, "")
    .replace(/\s+/g, " ").trim()
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS - 1).trimEnd()}…` : text
}

async function workOutputs(store: Store, sessionIds: string[]) {
  const outputs = new Map<string, BotWorkOutput[]>()
  for (const { sessionId, kind, payload } of await store.listPublications(sessionIds)) {
    const artifact = kind === "artifact_published" ? ArtifactPublication.safeParse(payload) : undefined
    const preview = kind === "preview_published" ? PreviewPublication.safeParse(payload) : undefined
    const output: BotWorkOutput | undefined = artifact?.success ? { kind: "artifact", ...artifact.data }
      : preview?.success ? { kind: "preview", ...preview.data } : undefined
    if (!output) continue
    const list = outputs.get(sessionId) ?? []
    // Attaching a file again publishes a new copy, so keep only the newest of each path.
    const same = (item: BotWorkOutput) => item.kind === "artifact" && output.kind === "artifact" && item.path === output.path
    if (list.length < MAX_OUTPUTS && !list.some(same)) list.push(output)
    outputs.set(sessionId, list)
  }
  return outputs
}

async function botActivity(store: Store, sessions: Session[], botId: string, offset: number, limit: number): Promise<BotActivity> {
  const children = new Map<string, Session[]>()
  // Roots include externally initiated sessions (e.g. Slack threads): bot-attributed
  // sessions without a parent, but not parented sessions lacking a task key.
  const roots = sessions.filter(session => session.botId === botId &&
    (session.isBotChat || session.taskKey || !session.parentSessionId))
  for (const session of sessions) {
    if (!session.taskKey || !session.parentSessionId) continue
    const siblings = children.get(session.parentSessionId) ?? []
    siblings.push(session)
    children.set(session.parentSessionId, siblings)
  }
  const members = new Map<string, Session>()
  const pending = [...roots]
  while (pending.length) {
    const session = pending.pop()!
    if (members.has(session.id)) continue
    members.set(session.id, session)
    for (const child of children.get(session.id) ?? []) pending.push(child)
  }
  const work = sessions.filter(session => !session.isBotChat && members.has(session.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
  const page = work.slice(offset, offset + limit)
  const ids = page.map(session => session.id)
  const [statuses, approvals, outputs, pullRequests] = await Promise.all([
    store.latestRunStatuses(ids),
    store.listPendingApprovals([...members.keys()]),
    workOutputs(store, ids),
    store.listSessionPullRequests(ids).then(groupPullRequestSummaries),
  ])
  const answers = await store.latestAnswers(ids.filter(id => statuses.get(id) === "completed"))
  const awaiting = new Set(approvals.map(approval => approval.sessionId))
  return {
    work: page.map(({ id, title, automationId, updatedAt }) => ({
      id, title, automationId, updatedAt,
      result: resultSummary(answers.get(id) ?? "") || undefined,
      pullRequests: pullRequests.get(id) ?? [],
      outputs: outputs.get(id) ?? [],
      status: awaiting.has(id) ? "waiting_approval" : statuses.get(id) ?? "not_started",
    })),
    workCount: work.length,
    pendingApprovals: approvals.map(({ id, sessionId, summary, createdAt }) => ({
      id, sessionId, summary, createdAt, sessionTitle: members.get(sessionId)!.title,
    })),
  }
}

export function registerBotRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: Pick<SessionOrchestrator, "createSession" | "startTask" | "getBlueprint" | "credentials"> & {
    sandboxRegistry?: Pick<SessionOrchestrator["sandboxRegistry"], "refreshIfStale">
  },
  skills: SkillsHub,
  syncBots?: () => void,
): void {
  const visibleBot = (bot: Bot, userId: string) => {
    if (bot.ownerId === userId) return bot
    const shared = sharedBot(bot)
    return {
      ...shared, chatGuests: undefined, workspaceEdit: undefined, mcpAccess: undefined, sharedTeamIds: undefined, sharedOrganizationId: undefined,
      systemPrompt: canEditBot(bot, userId) ? shared.systemPrompt : "",
    }
  }
  const teamSharing = (user: AuthUser, directory: Store = store) => canShareWithTeam(directory, config.authMode, user)
  app.get("/api/sharing-groups", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return sharingGroups(store, user.id, user.teamId)
  })

  app.get("/api/bots", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const bots = (await botStore(store).listBots()).filter(bot => !bot.incognito || !actingUser(request))
    if ((request.query as { scope?: string }).scope === "mine") return { bots: bots.filter(bot => bot.ownerId === user.id) }
    let account: ReturnType<typeof findDirectoryUser> | undefined
    const viewer = () => account ??= findDirectoryUser(store, user.id)
    let found: ReturnType<typeof groupIdsOf> | undefined
    const groups = () => found ??= groupIdsOf(store, user.id, user.teamId)
    const allowed = await Promise.all(bots.map(bot => canUseBot(store, bot, user.id, user.teamId, viewer, groups)))
    return { bots: bots.filter((_, i) => allowed[i]).map(bot => visibleBot(bot, user.id)), canShareWithTeam: await teamSharing(user) }
  })

  app.get<{ Params: { id: string } }>("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const bot = await botStore(store).getBot(request.params.id)
    if (!bot || !await canUseBot(store, bot, user.id, user.teamId)) return reply.status(404).send({ error: "Bot not found" })
    return { bot: visibleBot(bot, user.id) }
  })

  app.get<{ Params: { id: string } }>("/api/bots/:id/activity", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const bot = await botStore(store).getBot(request.params.id)
    if (!bot || !await canUseBot(store, bot, user.id, user.teamId)) return reply.status(404).send({ error: "Bot not found" })
    const query = z.object({
      offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(30),
    }).safeParse(request.query)
    if (!query.success) return reply.status(400).send({ error: "Invalid work page." })
    return botActivity(store, await requestSessions(store, user.id, Boolean(actingUser(request))), request.params.id, query.data.offset, query.data.limit)
  })

  app.get<{ Querystring: { q?: string } }>("/api/people", {
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { people: await searchPeople(store, user.id, String(request.query.q ?? "")) }
  })

  app.post("/api/bots", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const defaults = body.harnessId == null || body.modelId == null
      ? await resolveSessionDefaults(store, config, (await readHarnessPolicy(store, {
          userId: user.id, teamId: user.teamId, isAdmin: user.role === "admin",
        }, config)).disabled)
      : undefined
    const parsed = BotSchema.safeParse({
      id: `bot-${randomUUID()}`,
      name: body.name,
      description: body.description ?? "",
      avatarIcon: body.avatarIcon,
      avatarColor: body.avatarColor,
      ownerId: user.id,
      visibility: body.incognito === true ? "private" : body.visibility ?? "private",
      ...(sharesGroups(body.visibility) && body.incognito !== true && { sharedTeamIds: body.sharedTeamIds ?? [], sharedOrganizationId: body.sharedOrganizationId ?? null }),
      ...(body.incognito !== undefined && { incognito: body.incognito }),
      mcpAccess: body.mcpAccess === undefined ? [] : body.mcpAccess,
      harnessId: body.harnessId ?? defaults?.harnessId,
      blueprintId: body.blueprintId ?? "portable-default",
      modelId: body.modelId ?? defaults?.modelId,
      systemPrompt: body.systemPrompt ?? "",
      maxChildSessions: body.maxChildSessions ?? 5,
      githubIdentity: body.githubIdentity ?? "app",
      enabled: body.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    })
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    const bot = parsed.data
    if (bot.visibility === "team" && !await teamSharing(user)) {
      return reply.status(400).send({ error: "My team is not an available visibility option." })
    }
    if (sharesGroups(bot.visibility)) {
      const refused = await shareRefusal(store, user, groupShare(bot))
      if (refused) return reply.status(400).send({ error: refused })
    }
    await orchestrator.sandboxRegistry?.refreshIfStale()
    try {
      orchestrator.getBlueprint(bot.blueprintId, { teamId: user.teamId, isAdmin: user.role === "admin" })
    } catch {
      return reply.status(400).send({ error: `Unknown sandbox '${bot.blueprintId}'.` })
    }
    await botStore(store).upsertBot(bot)
    syncBots?.()
    return reply.status(201).send({ bot })
  })

  app.patch("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const parsed = BotUpdateSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Invalid bot settings." })
    if (parsed.data.blueprintId !== undefined) {
      await orchestrator.sandboxRegistry?.refreshIfStale()
      try {
        orchestrator.getBlueprint(parsed.data.blueprintId, { teamId: user.teamId, isAdmin: user.role === "admin" })
      } catch {
        return reply.status(400).send({ error: `Unknown sandbox '${parsed.data.blueprintId}'.` })
      }
    }
    // Asks the gateway if needed, before the locks below: checks inside them use the saved answer.
    await groupIdsOf(store, user.id, user.teamId)
    const bot = await store.withTaskLock(id, null, async tx => {
      const existing = await botStore(tx).getBot(id)
      if (!existing || !canEditBot(existing, user.id) || !await canUseBot(tx, existing, user.id, user.teamId)) return null
      const { expectedUpdatedAt, expectedWorkspaceEdit, chatAccess, ...patch } = parsed.data
      const owner = existing.ownerId === user.id
      if (!owner && (chatAccess || expectedWorkspaceEdit !== undefined || !MemberSettings.safeParse(patch).success)) {
        throw taskError(403, "Only the bot owner can change these settings.")
      }
      // The version of what this person was shown, and of what their save replaces. The owner's
      // choice between the two versions also names the workspace version it was made on.
      const seen = (owner ? existing : sharedBot(existing)).updatedAt
      if ((expectedUpdatedAt !== undefined && expectedUpdatedAt !== seen)
        || (expectedWorkspaceEdit !== undefined && expectedWorkspaceEdit !== existing.workspaceEdit?.updatedAt)) {
        throw taskError(409, "This bot changed while you were editing. Review the latest version, then save again.")
      }
      if (patch.visibility === "team" && !await teamSharing(user, tx)) {
        throw taskError(400, "My team is not an available visibility option.")
      }
      const incognito = patch.incognito ?? existing.incognito ?? false
      if (incognito) {
        if (chatAccess || (patch.visibility && patch.visibility !== "private")) throw taskError(400, "Only you can use an incognito bot. Change Privacy to Standard to share it.")
        patch.visibility = "private"
        if (!existing.incognito) await tx.hideBotSessions(id, existing.ownerId)
      }
      const visibility = patch.visibility ?? existing.visibility ?? "private"
      if (!sharesGroups(visibility)) Object.assign(patch, { sharedTeamIds: [], sharedOrganizationId: null })
      else if (patch.visibility !== undefined || patch.sharedTeamIds !== undefined || patch.sharedOrganizationId !== undefined) {
        const refused = await shareRefusal(tx, user, groupShare({ ...existing, ...patch }), groupShare(existing))
        if (refused) throw taskError(400, refused)
      }
      // Someone else's text already runs with this bot, for what it could reach when they were allowed to write it.
      if (BotPolicy.lends(existing) && !BotPolicy.lends({ ...existing, ...patch })) {
        const lent = (await tx.listAutomations()).find(auto => auto.botId === id && auto.editedBy)
        if (lent) throw taskError(400, `Someone else last changed “${lent.name}”, which runs with this bot. Open it under Automations, check it and save it. Then you can give this bot all your connectors or your GitHub account.`)
      }
      let chatGuests = visibility === "private" && !incognito ? existing.chatGuests ?? [] : []
      if (chatAccess) {
        if (visibility !== "private") throw taskError(400, "Individual chat access requires a private bot.")
        const guests = await changeChatAccess(tx, existing, chatAccess)
        if (!guests) throw taskError(400, "Enter the verified email of another active workspace member.")
        chatGuests = guests
      }
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(seen) + 1)).toISOString()
      return botStore(tx).upsertBot(BotSchema.parse({ ...applyEdit(existing, patch, owner, updatedAt), chatGuests }))
    })
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    syncBots?.()
    return { bot: visibleBot(bot, user.id) }
  })

  // Anyone but the owner gets the same answer as for a bot that does not exist.
  const secretsPath = "/api/bots/:id/secrets"
  app.get<{ Params: { id: string } }>(secretsPath, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    reply.header("cache-control", "no-store")
    const { id } = request.params
    if ((await botStore(store).getBot(id))?.ownerId !== user.id) return reply.status(404).send({ error: "Bot not found" })
    return { names: Object.keys(await orchestrator.credentials.botSecrets.read(id)).sort() }
  })
  app.put<{ Params: { id: string } }>(secretsPath, { bodyLimit: 32_768 }, async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params
    if ((await botStore(store).getBot(id))?.ownerId !== user.id) return reply.status(404).send({ error: "Bot not found" })
    const parsed = SecretChange.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: "Invalid secret name or value." })
    // Under the lock that deletes the bot, so a late save cannot leave its secrets behind.
    const saved = await store.withTaskLock(id, null, async tx => {
      if (!await botStore(tx).getBot(id)) return false
      await orchestrator.credentials.botSecrets.change(id, parsed.data.name, parsed.data.value, tx)
      return true
    })
    return saved ? { ok: true } : reply.status(404).send({ error: "Bot not found" })
  })

  app.post("/api/bots/:id/chat", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const bot = await botStore(store).getBot(id)
    if (!bot || !await canUseBot(store, bot, user.id, user.teamId)) return reply.status(404).send({ error: "Bot not found" })
    if (!bot.enabled) return reply.status(400).send({ error: "This bot is disabled. Enable it before starting a session." })
    const settings = chatSettings(bot.ownerId === user.id ? bot : sharedBot(bot))
    const session = await orchestrator.createSession({
      ...settings, userId: user.id, teamId: user.teamId, isAdmin: user.role === "admin", acting: Boolean(actingUser(request)),
    })
    return { session }
  })

  app.post("/api/bots/:id/delegate", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const bot = await botStore(store).getBot(id)
    if (bot?.ownerId !== user.id) return reply.status(404).send({ error: "Bot not found" })
    if (!bot.enabled) return reply.status(400).send({ error: "This bot is disabled. Enable it before starting a session." })
    const parsed = DelegationSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "Enter a task for this bot." })
    const { mentions, uploadIds: uploads, ...task } = parsed.data
    const selection = await skills.select(user.id, task.prompt, mentions)
    const result = await orchestrator.startTask({
      ...task, ...selection, uploads, bot, userAuthored: true, delegateMcp: true, userId: user.id, teamId: user.teamId,
      initiator: { source: "web", userId: user.id },
    })
    if (!result) return reply.status(429).send({ error: "This bot has reached its background task limit." })
    return reply.status(result.deduplicated ? 200 : 201).send(result)
  })

  app.delete("/api/bots/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    // Use the same bot lock as chat, task and schedule creation. Check all
    // owners' dependencies without exposing another user's work.
    const result = await store.withTaskLock(id, null, async tx => {
      if ((await botStore(tx).getBot(id))?.ownerId !== user.id) return "missing"
      if (await botStore(tx).botInUse(id)) return "in-use"
      await tx.updateGatewayGrant(botSecretsKey(id), async () => null)
      return await botStore(tx).deleteBot(id) ? "deleted" : "missing"
    })
    if (result === "missing") return reply.status(404).send({ error: "Bot not found" })
    if (result === "in-use") {
      return reply.status(409).send({ error: "This bot is still used by a chat, task, or automation. Remove those links before deleting it." })
    }
    syncBots?.()
    return { ok: true }
  })
}
