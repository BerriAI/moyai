import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { SignInRequired } from "../gateway/login.js"
import { serveAttachment } from "../slack/files.js"
import { slackDecision, type SlackEventTelemetry } from "../slack/telemetry.js"
import { managerCallback } from "@moyai/shared"
import type { SlackWorkspace } from "../slack/workspace.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"

const oauthStateCookie = "moyai_slack_oauth_state"
const revision = z.string().uuid()
const appCredentials = z.object({
  revision: revision.nullable(),
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().trim().max(4096).optional(),
  signingSecret: z.string().trim().max(4096).optional(),
}).strict()
const link = z.object({
  code: z.string().trim().regex(/^[A-Z0-9]{2,32}\.[a-f0-9]{32}$/),
  allowTools: z.boolean(), allowChannelTools: z.boolean().optional(),
}).strict()
const preferences = z.object({
  allowChannelTools: z.boolean().optional(),
  allowOrganization: z.boolean().optional(),
}).strict()
const profileLink = z.object({
  token: z.string().max(1024).regex(/^[\w-]+\.[\w-]+$/), allowTools: z.boolean().optional(),
}).strict()

function readProfileLink(body: unknown) {
  const parsed = profileLink.safeParse(body)
  if (!parsed.success) throw invalidProfileLink()
  return parsed.data
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return value.slice(0, end)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function registerSlackRoutes(app: FastifyInstance, config: AppConfig, slack?: SlackWorkspace) {
  const baseUrl = trimTrailingSlashes(config.publicUrl)
  const secureCookie = baseUrl.startsWith("https://")

  // Public signed HTTP Events API webhook (Slack retries if not acknowledged within 3s).
  app.register(async events => {
    const rawBodies = new WeakMap<FastifyRequest, Buffer>()
    const parseJson = events.getDefaultJsonParser("error", "error")
    events.removeContentTypeParser("application/json")
    events.addContentTypeParser<Buffer>("application/json", { parseAs: "buffer" }, (request, body, done) => {
      rawBodies.set(request, body)
      parseJson(request, body.toString("utf8"), done)
    })
    async function receiveEvent(request: FastifyRequest, reply: FastifyReply, managedBotId?: string) {
      const telemetry: SlackEventTelemetry = {}
      const retry = request.headers["x-slack-retry-num"]
      if (typeof retry === "string" && /^\d{1,3}$/.test(retry)) telemetry.retryNum = Number(retry)
      try {
        if (!slack || (managedBotId !== undefined && !/^bot-[a-f0-9-]+$/.test(managedBotId))) {
          slackDecision(telemetry, "rejected", "not_configured")
          return reply.code(401).send(managedBotId ? undefined : { error: "Slack integration is not configured." })
        }
        const verified = await slack.verifySignature(request.headers, rawBodies.get(request), managedBotId)
        if (!verified || (managedBotId && !verified.settings)) {
          slackDecision(telemetry, "rejected", "invalid_signature")
          return reply.code(401).send(managedBotId ? undefined : { error: "Invalid Slack signature." })
        }
        const body = request.body
        const settings = verified.settings
        telemetry.installation = settings?.installation
        if (isRecord(body)) {
          const event = isRecord(body.event) ? body.event : {}
          if (typeof body.team_id === "string") telemetry.teamId = body.team_id
          if (typeof body.event_id === "string") telemetry.eventId = body.event_id
          if (typeof event.type === "string") telemetry.eventType = event.type
          else if (typeof body.type === "string") telemetry.eventType = body.type
          if (typeof event.subtype === "string") telemetry.subtype = event.subtype
          if (typeof event.channel === "string") telemetry.channel = event.channel
          if (typeof event.ts === "string") telemetry.ts = event.ts
        }
        if (isRecord(body) && body.type === "url_verification" && typeof body.challenge === "string") {
          slackDecision({ ...telemetry, eventType: "url_verification" }, "filtered", "url_verification")
          return { challenge: body.challenge }
        }
        if ((!managedBotId && !settings?.botToken) || !settings) {
          slackDecision(telemetry, "filtered", "not_configured")
        } else {
          if (!managedBotId && isRecord(body) && body.type === "event_callback") {
            await slack.observeEvent(body, settings, telemetry)
          }
          await slack.handleEvent(body, settings, managedBotId, telemetry)
        }
        return { ok: true }
      } catch (error) {
        slackDecision(telemetry, "failed", "webhook_error", { error })
        return reply.code(500).send({ error: "Could not process Slack event." })
      }
    }
    events.post("/hooks/slack/events", { bodyLimit: 131_072 }, (request, reply) => receiveEvent(request, reply))
    events.post<{ Params: { id: string } }>("/hooks/slack/bots/:id", { bodyLimit: 131_072 },
      (request, reply) => receiveEvent(request, reply, request.params.id))
    // Signed interactivity webhook (block_actions and block_suggestion). Slack posts a form whose
    // `payload` field is JSON and expects an acknowledgement within 3s.
    events.addContentTypeParser<Buffer>("application/x-www-form-urlencoded", { parseAs: "buffer" }, (request, body, done) => {
      rawBodies.set(request, body)
      try {
        done(null, Object.fromEntries(new URLSearchParams(body.toString("utf8"))))
      } catch (error) {
        done(error as Error)
      }
    })
    // block_actions payloads echo the full source message (up to 100 dropdown
    // options) URL-encoded, so they run far larger than Events API bodies.
    events.post("/hooks/slack/interactive", { bodyLimit: 1_048_576 }, async (request, reply) => {
      if (!slack) return reply.code(401).send({ error: "Slack integration is not configured." })
      const verified = await slack.verifySignature(request.headers, rawBodies.get(request))
      if (!verified) return reply.code(401).send({ error: "Invalid Slack signature." })
      const body = request.body
      if (isRecord(body) && typeof body.payload === "string") {
        let payload: unknown
        try {
          payload = JSON.parse(body.payload)
        } catch {
          return { ok: true }
        }
        if (isRecord(payload) && payload.type === "block_suggestion") {
          if (!verified.settings?.botToken) return { options: [] }
          // Slack needs suggestions inline within three seconds. A slow catalog
          // can finish warming for the next keystroke after this response.
          let timer: NodeJS.Timeout | undefined
          try {
            return await Promise.race([
              slack.suggestOptions(payload, verified.settings),
              new Promise(resolve => { timer = setTimeout(() => resolve({ options: [] }), 2500) }),
            ])
          } catch {
            return { options: [] }
          } finally {
            clearTimeout(timer)
          }
        }
        if (!verified.settings?.botToken) return { ok: true }
        try {
          await slack.acceptInteraction(payload, verified.settings)
        } catch {
          return reply.code(503).send({ error: "Could not accept Slack interaction." })
        }
      }
      return { ok: true }
    })
  })

  app.register(async routes => {
    // Avoid reflecting credentials through parser, SDK or database errors.
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError || error instanceof SignInRequired) return reply.code(error.statusCode).send({ error: error.message })
      const status = (error as { statusCode?: number }).statusCode ?? 500
      return reply.code(status).send({ error: status === 400 ? "Check your Slack settings and try again." : "Slack settings are unavailable." })
    })
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (request.routeOptions.url?.startsWith("/api/admin/") && user.role !== "admin") {
        return reply.code(403).send({ error: "Only admins can manage the Slack workspace." })
      }
    })
    routes.get("/api/integrations/slack/threads", async request => ({
      sessions: slack ? await slack.sessionIds(getRequestUser(request, config)!) : [],
    }))
    const managerCookie = "moyai_bot_slack_state"
    routes.get<{ Params: { id: string } }>("/api/bots/:id/slack", async request => {
      if (!slack) return { available: false }
      return { available: true, ...await slack.managed.status(getRequestUser(request, config)!, request.params.id) }
    })
    routes.post<{ Params: { id: string } }>("/api/bots/:id/slack", async (request, reply) => {
      if (!slack) throw new WorkspaceError("Ask an admin to connect Slack to Moyai first.")
      const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(request.body)
      const result = await slack.managed.start(getRequestUser(request, config)!, request.params.id, sessionId)
      if (!("cookie" in result)) return result
      reply.setCookie(managerCookie, result.cookie, {
        httpOnly: true, sameSite: "lax", secure: secureCookie, path: managerCallback, maxAge: 600,
      })
      return { url: result.url }
    })
    routes.get(managerCallback, async (request, reply) => {
      reply.clearCookie(managerCookie, { path: managerCallback })
      const query = z.object({ code: z.string(), state: z.string() }).safeParse(request.query)
      const session = slack?.managed.returnSession(getRequestUser(request, config)!, request.cookies[managerCookie])
      const back = session ? baseUrl + "/sessions/" + encodeURIComponent(session) : baseUrl + "/"
      if (!slack || !query.success) return reply.redirect(back + "?bot_slack_error=Slack+authorization+cancelled")
      try {
        const id = await slack.managed.complete(getRequestUser(request, config)!, query.data.code, query.data.state, request.cookies[managerCookie])
        return reply.redirect(baseUrl + "/sessions/" + encodeURIComponent(id))
      } catch (error) {
        const message = error instanceof WorkspaceError ? error.message : "Could not add this bot to Slack."
        return reply.redirect(back + "?bot_slack_error=" + encodeURIComponent(message))
      }
    })
    if (!slack) {
      routes.get("/api/integrations/slack", async () => ({ available: false, bot: null, workspace: null, linked: false }))
      routes.get("/api/admin/integrations/slack", async () => {
        throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503)
      })
      return
    }
    routes.get("/api/admin/integrations/slack", async () => {
      return slack.status()
    })
    routes.put("/api/admin/integrations/slack", { bodyLimit: 12_288, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const parsed = appCredentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter the Client ID, Client Secret, and Signing Secret from your Slack app.")
      const { revision: rev, clientId, clientSecret, signingSecret } = parsed.data
      return slack.saveApp(rev, { clientId, clientSecret, signingSecret })
    })
    routes.delete("/api/admin/integrations/slack", async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Slack settings and try again.")
      return slack.saveApp(parsed.data.revision, null)
    })
    routes.post("/api/admin/integrations/slack/oauth/start", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
      const user = getRequestUser(request, config)!
      const { url, stateCookie } = await slack.startOAuth(user.id)
      reply.setCookie(oauthStateCookie, stateCookie, {
        httpOnly: true,
        sameSite: "lax",
        secure: secureCookie,
        path: "/api/admin/integrations/slack/oauth/callback",
        maxAge: 600,
      })
      return { url }
    })
    routes.get("/api/admin/integrations/slack/oauth/callback", async (request, reply) => {
      reply.clearCookie(oauthStateCookie, { path: "/api/admin/integrations/slack/oauth/callback" })
      const query = isRecord(request.query) ? request.query : {}
      if (typeof query.error === "string" && query.error) {
        return reply.redirect(`${baseUrl}/?slack_error=${encodeURIComponent(query.error)}`)
      }
      const code = typeof query.code === "string" ? query.code : ""
      const state = typeof query.state === "string" ? query.state : ""
      if (!code || !state) {
        return reply.redirect(`${baseUrl}/?slack_error=${encodeURIComponent("Missing OAuth code or state.")}`)
      }
      try {
        await slack.completeOAuth(getRequestUser(request, config)!.id, code, state, request.cookies[oauthStateCookie])
        return reply.redirect(`${baseUrl}/?slack=connected`)
      } catch (error) {
        const message = error instanceof WorkspaceError ? error.message : "Could not complete Slack OAuth."
        return reply.redirect(`${baseUrl}/?slack_error=${encodeURIComponent(message)}`)
      }
    })
    routes.get("/api/integrations/slack", async request => {
      const settings = await slack.current()
      if (!settings?.botToken) return { available: true, bot: null, workspace: null, linked: false }
      const user = getRequestUser(request, config)!
      const profile = await slack.messages.linkedSender(settings.installation, { userId: user.id, teamId: user.teamId })
      const linked = !!profile || await slack.messages.isLinked(settings.installation, user.id)
      return { available: true, bot: settings.bot ?? null, workspace: settings.workspace ?? null, linked,
        allowChannelTools: profile?.allowChannelTools, allowOrganization: profile?.allowOrganization }
    })
    routes.patch("/api/integrations/slack/preferences", async request => {
      const settings = await slack.current()
      if (!settings?.botToken) throw new WorkspaceError("Connect a Slack workspace first.")
      const parsed = preferences.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Check your Slack preferences.")
      await slack.messages.setPreferences(settings.installation, getRequestUser(request, config)!, parsed.data)
      return { ok: true }
    })
    routes.get("/api/integrations/slack/threads/:id/files/:messageId/:fileId", (request, reply) => {
      const { id, messageId, fileId } = request.params as Record<string, string>
      return serveAttachment(reply, { messageId, fileId }, () =>
        slack.attachmentSource(getRequestUser(request, config)!, id, messageId, fileId))
    })
    routes.get("/api/integrations/slack/threads/:id", async (request, reply) => {
      reply.header("cache-control", "no-store")
      const { id } = request.params as { id: string }
      const query = z.object({
        cursor: z.string().max(2048).optional(), oldest: z.string().regex(/^\d+(?:\.\d+)?$/).optional(),
      }).safeParse(request.query)
      if (!query.success) throw new WorkspaceError("Invalid Slack cursor.")
      return slack.sessionThread(getRequestUser(request, config)!, id, query.data.cursor, query.data.oldest)
    })
    routes.post("/api/integrations/slack/link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const settings = await slack.current()
      if (!settings?.botToken) throw new WorkspaceError("Connect a Slack workspace first.")
      const parsed = link.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Paste the private code from your Slack DM.")
      const { code, allowTools, allowChannelTools } = parsed.data
      const { allowOrganization } = await slack.messages.link(settings.installation, code, getRequestUser(request, config)!, allowTools, allowChannelTools)
      return { ok: true, allowOrganization }
    })
    routes.post("/api/integrations/slack/profile-link/preview", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      return slack.confirmProfileLink(readProfileLink(request.body).token)
    })
    routes.post("/api/integrations/slack/profile-link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const { token, allowTools } = readProfileLink(request.body)
      const { resuming } = await slack.confirmProfileLink(token, getRequestUser(request, config)!, allowTools)
      return { ok: true, resuming }
    })
  })
}
