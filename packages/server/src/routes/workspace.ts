import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { SignInRequired } from "../gateway/login.js"
import type { ReplyWorkspace } from "../workspace/delivery-reply.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"

const link = (id: string) => z.object({
  code: z.string().trim().max(1024).regex(id === "teams" ? /^\S+\.[a-f0-9]{32}$/ : /^[A-Z0-9]{2,32}\.[a-f0-9]{32}$/),
  allowTools: z.boolean(), allowChannelTools: z.boolean().optional(),
}).strict()
const preferences = z.object({
  allowChannelTools: z.boolean().optional(),
  allowOrganization: z.boolean().optional(),
}).strict()
const profileLink = (name: string) => z.object({
  token: z.string().max(2048).regex(name === "Teams" ? /^[\w-]+$/ : /^[\w-]+\.[\w-]+$/), allowTools: z.boolean().optional(),
}).strict()

function readProfileLink(body: unknown, name: string) {
  const parsed = profileLink(name).safeParse(body)
  if (!parsed.success) throw invalidProfileLink(name)
  return parsed.data
}

export function workspaceAuth(routes: FastifyInstance, config: AppConfig, name: string) {
  // Avoid reflecting credentials through parser, SDK or database errors.
  routes.setErrorHandler((error, _request, reply) => {
    if (error instanceof WorkspaceError || error instanceof SignInRequired) return reply.code(error.statusCode).send({ error: error.message })
    const status = (error as { statusCode?: number }).statusCode ?? 500
    return reply.code(status).send({ error: status === 400 ? `Check your ${name} settings and try again.` : `${name} settings are unavailable.` })
  })
  routes.addHook("onRequest", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (request.routeOptions.url?.startsWith("/api/admin/") && user.role !== "admin") {
      return reply.code(403).send({ error: `Only admins can manage the ${name} workspace.` })
    }
  })
}

export function workspaceAccount(routes: FastifyInstance, config: AppConfig, bot: ReplyWorkspace) {
  const { id, name } = bot.messages.channel
  const path = `/api/integrations/${id}`
  const current = async () => {
    const settings = await bot.current()
    if (!settings) return
    if ("tenantId" in settings) return { installation: settings.installation, workspace: "Microsoft Teams", bot: "Moyai" }
    if (settings.botToken) return settings
  }
  routes.get(path, async request => {
    const settings = await current()
    if (!settings) return { available: true, bot: null, workspace: null, linked: false }
    const user = getRequestUser(request, config)!
    const profile = await bot.messages.linkedSender(settings.installation, { userId: user.id, teamId: user.teamId })
    const linked = !!profile || await bot.messages.isLinked(settings.installation, user.id)
    return { available: true, bot: settings.bot ?? null, workspace: settings.workspace ?? null, linked,
      allowChannelTools: profile?.allowChannelTools, allowOrganization: profile?.allowOrganization }
  })
  routes.patch(`${path}/preferences`, async request => {
    const settings = await current()
    if (!settings) throw new WorkspaceError(`Connect a ${name} workspace first.`)
    const parsed = preferences.safeParse(request.body)
    if (!parsed.success) throw new WorkspaceError(`Check your ${name} preferences.`)
    await bot.messages.setPreferences(settings.installation, getRequestUser(request, config)!, parsed.data)
    return { ok: true }
  })
  routes.post(`${path}/link`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
    const settings = await current()
    if (!settings) throw new WorkspaceError(`Connect a ${name} workspace first.`)
    const parsed = link(id).safeParse(request.body)
    if (!parsed.success) throw new WorkspaceError(`Paste the private code from your ${name} DM.`)
    const { code, allowTools, allowChannelTools } = parsed.data
    const { allowOrganization, sender } = await bot.messages.link(settings.installation, code, getRequestUser(request, config)!, allowTools, allowChannelTools)
    if ("announceLink" in bot) bot.announceLink(settings.installation, sender)
    return { ok: true, allowOrganization }
  })
  routes.post(`${path}/sign-in`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
    const settings = await current()
    const parsed = z.object({ token: z.string().max(1024).regex(/^[\w-]+$/) }).strict().safeParse(request.body)
    if (!settings || !parsed.success) throw invalidProfileLink(name)
    const sender = await bot.messages.confirmSignIn(settings.installation, parsed.data.token, getRequestUser(request, config)!)
    if (sender && "announceLink" in bot) bot.announceLink(settings.installation, sender, "sign-in")
    return { ok: true }
  })
  routes.post(`${path}/profile-link/preview`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
    return bot.confirmProfileLink(readProfileLink(request.body, name).token)
  })
  routes.post(`${path}/profile-link`, { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
    const { token, allowTools } = readProfileLink(request.body, name)
    const { resuming } = await bot.confirmProfileLink(token, getRequestUser(request, config)!, allowTools)
    return { ok: true, resuming }
  })
}
