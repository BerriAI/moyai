import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import { can } from "../auth/roles.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { stripTrailingSlashes } from "@moyai/core"
import { serveAttachment } from "../slack/files.js"
import { slackInteractionBodyLimit } from "../slack/profiles.js"
import { slackDecision, type SlackEventTelemetry } from "../slack/telemetry.js"
import { BotSlackAccess, BotSlackDirectory, BotSlackSetup, managerCallback, slackEventsPath, SlackSyncRequest } from "@moyai/shared"
import type { SlackWorkspace } from "../slack/workspace.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"
import { captureWebhookBodies, isRecord, slackSignatureVerifier } from "./integrations.js"
import { botStore } from "../plugins/bots/store.js"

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
const signInLink = z.object({ token: z.string().max(1024).regex(/^[\w-]+$/) }).strict()

function readProfileLink(body: unknown) {
  const parsed = profileLink.safeParse(body)
  if (!parsed.success) throw invalidProfileLink()
  return parsed.data
}

export function registerSlackRoutes(app: FastifyInstance, config: AppConfig, slack?: SlackWorkspace, store?: Store) {
  const baseUrl = stripTrailingSlashes(config.publicUrl)
  const secureCookie = baseUrl.startsWith("https://")

  app.register(async hooks => {
    const rawBodies = captureWebhookBodies(hooks)
    hooks.addContentTypeParser<Buffer>("application/x-www-form-urlencoded", { parseAs: "buffer" }, (request, body, done) => {
      rawBodies.set(request, body)
      done(null, Object.fromEntries(new URLSearchParams(body.toString())))
    })
    const interactive = "/hooks/slack/interactive"
    const events = slackEventsPath
    hooks.get<{ Params: { id: string }; Querystring: { sig?: unknown } }>(
      events + "/avatar/:id.png", async (request, reply) => {
        const png = await slack?.managed.avatar(request.params.id, request.query.sig)
        if (!png) return reply.code(404).send()
        return reply.header("cache-control", "no-store").type("image/png").send(png)
      },
    )
    hooks.post(events, { bodyLimit: 131_072, config: { earlyTraceParent: true } }, receive)
    hooks.post("/hooks/slack/bots/:id", { bodyLimit: 131_072, config: { earlyTraceParent: true } }, receive)
    // Actions echo the entire picker, including all dropdown options.
    hooks.post(interactive, { bodyLimit: slackInteractionBodyLimit, config: { earlyTraceParent: true } }, receive)

    async function receive(request: FastifyRequest<{ Params: { id?: string }; Querystring: { bot?: unknown } }>, reply: FastifyReply) {
      const isInteraction = request.routeOptions.url === interactive
      const telemetry: SlackEventTelemetry = {}
      const retry = request.headers["x-slack-retry-num"]
      if (typeof retry === "string" && /^\d{1,3}$/.test(retry)) telemetry.retryNum = Number(retry)
      try {
        if (!slack) {
          if (!isInteraction) slackDecision(telemetry, "rejected", "not_configured")
          return reply.code(401).send({ error: "Slack integration is not configured." })
        }
        const id = request.routeOptions.url === events ? request.query.bot : request.params.id
        if (id !== undefined && (typeof id !== "string" || !/^bot-[a-f0-9-]+$/.test(id))) {
          slackDecision(telemetry, "rejected", "not_configured")
          return reply.code(401).send()
        }
        const verify = slackSignatureVerifier(request, rawBodies.get(request))
        const settings = verify ? await slack.current() : null
        const managed = id && settings ? await slack.managed.get(settings.installation, id) : undefined
        const secret = id ? managed?.signingSecret : settings?.signingSecret ?? config.slackApp?.signingSecret
        if (!secret || !verify?.(secret)) {
          if (!isInteraction) slackDecision(telemetry, "rejected", "invalid_signature")
          return reply.code(401).send({ error: "Invalid Slack signature." })
        }
        const body = request.body
        // Acknowledge only after the inbox or action write succeeds, so Slack can retry.
        if (isInteraction) {
          if (!isRecord(body) || typeof body.payload !== "string") return { ok: true }
          let payload: unknown
          try {
            payload = JSON.parse(body.payload)
          } catch {
            return { ok: true }
          }
          if (isRecord(payload) && payload.type === "block_suggestion") {
            if (!settings?.botToken) return { options: [] }
            // Slack needs suggestions inline within three seconds. A slow catalog
            // can finish warming for the next keystroke after this response.
            let timer: NodeJS.Timeout | undefined
            try {
              return await Promise.race([
                slack.suggestOptions(payload, settings),
                new Promise(resolve => { timer = setTimeout(() => resolve({ options: [] }), 2500) }),
              ])
            } catch {
              return { options: [] }
            } finally {
              clearTimeout(timer)
            }
          }
          if (!settings?.botToken) return { ok: true }
          try {
            await slack.acceptInteraction(payload, settings)
          } catch {
            return reply.code(503).send({ error: "Could not accept Slack interaction." })
          }
          return { ok: true }
        }
        telemetry.installation = settings?.installation
        if (!isRecord(body)) {
          slackDecision(telemetry, "filtered", "invalid_event")
          return { ok: true }
        }
        const event = isRecord(body.event) ? body.event : {}
        if (typeof body.team_id === "string") telemetry.teamId = body.team_id
        if (typeof body.event_id === "string") telemetry.eventId = body.event_id
        if (typeof event.type === "string") telemetry.eventType = event.type
        else if (typeof body.type === "string") telemetry.eventType = body.type
        if (typeof event.subtype === "string") telemetry.subtype = event.subtype
        if (typeof event.channel === "string") telemetry.channel = event.channel
        if (typeof event.ts === "string") telemetry.ts = event.ts
        if (body.type === "url_verification" && typeof body.challenge === "string") {
          slackDecision({ ...telemetry, eventType: "url_verification" }, "filtered", "url_verification")
          return { challenge: body.challenge }
        }
        if (!settings?.botToken) {
          slackDecision(telemetry, "filtered", "not_configured")
        } else if (body.type !== "event_callback") {
          slackDecision(telemetry, "filtered", "unsupported_event_type")
        } else {
          if (!id || managed?.appId === body.api_app_id) await slack.observeEvent(body, settings, telemetry, id)
          await slack.handleEvent(body, settings, id, telemetry)
        }
        return { ok: true }
      } catch (error) {
        if (!isInteraction) slackDecision(telemetry, "failed", "webhook_error", { error })
        throw error
      }
    }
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
      if (request.routeOptions.url?.startsWith("/api/admin/") && !can(user, "slack.manage")) {
        return reply.code(403).send({ error: "Your role does not include managing the Slack workspace." })
      }
    })
    routes.get("/api/integrations/slack/threads", async request => ({
      sessions: slack ? await slack.sessionIds(getRequestUser(request, config)!) : [],
    }))
    const sync = "/api/integrations/slack/threads/:id/sync"
    routes.get<{ Params: { id: string } }>(sync, async (request, reply) => {
      reply.header("cache-control", "no-store")
      if (!slack) return { state: "setup" }
      return slack.sessionSync(getRequestUser(request, config)!, request.params.id)
    })
    routes.post<{ Params: { id: string } }>(sync, {
      bodyLimit: 1024, config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    }, async request => {
      if (!slack) throw new WorkspaceError("Connect a Slack workspace first.", 409)
      const parsed = SlackSyncRequest.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Choose your direct messages or a Slack channel.")
      return slack.sessionSync(getRequestUser(request, config)!, request.params.id, parsed.data)
    })
    const managerCookie = "moyai_bot_slack_state"
    const botSlack = "/api/bots/:id/slack"
    routes.get<{ Params: { id: string }; Querystring: { checkOnly?: string } }>(botSlack, async (request, reply) => {
      reply.header("cache-control", "no-store")
      const user = getRequestUser(request, config)!
      if (slack) return slack.managed.status(user, request.params.id, request.query.checkOnly === "true")
      if ((store && await botStore(store).getBot(request.params.id))?.ownerId !== user.id) throw new WorkspaceError("Bot unavailable.", 404)
      return { available: false }
    })
    routes.post<{ Params: { id: string } }>(botSlack, async (request, reply) => {
      if (!slack) {
        if ((store && await botStore(store).getBot(request.params.id))?.ownerId !== getRequestUser(request, config)!.id) {
          throw new WorkspaceError("Bot unavailable.", 404)
        }
        throw new WorkspaceError("Ask an admin to connect Slack to Moyai first.")
      }
      const input = BotSlackSetup.safeParse(request.body)
      if (!input.success) throw new WorkspaceError("Choose a valid bot and a Slack name of up to 35 characters.")
      const { sessionId, action, name } = input.data
      const result = await slack.managed.start(getRequestUser(request, config)!, request.params.id, sessionId, action, name)
      if (!("url" in result) || !result.cookie) return result
      reply.setCookie(managerCookie, result.cookie, {
        httpOnly: true, sameSite: "lax", secure: secureCookie, path: managerCallback, maxAge: 600,
      })
      return { url: result.url }
    })
    routes.get<{ Params: { id: string } }>(`${botSlack}/choices`, async (request, reply) => {
      reply.header("cache-control", "no-store")
      if (!slack) throw new WorkspaceError("Connect Slack first.", 409)
      const query = z.object({ kind: BotSlackDirectory }).safeParse(request.query)
      if (!query.success) throw new WorkspaceError("Choose channels or members.")
      return slack.managed.choices(getRequestUser(request, config)!, request.params.id, query.data.kind)
    })
    routes.patch<{ Params: { id: string } }>(botSlack, async request => {
      if (!slack) throw new WorkspaceError("Connect Slack first.", 409)
      const access = BotSlackAccess.safeParse(request.body)
      if (!access.success) throw new WorkspaceError("Choose up to 200 channels and 200 workspace members.")
      return slack.managed.saveAccess(getRequestUser(request, config)!, request.params.id, access.data)
    })
    routes.post<{ Params: { id: string } }>(`${botSlack}/channels`, async request => {
      if (!slack) throw new WorkspaceError("Connect Slack first.", 409)
      const input = z.object({ channel: BotSlackAccess.shape.allowedChannels.element }).strict().safeParse(request.body)
      if (!input.success) throw new WorkspaceError("Choose a public Slack channel.")
      await slack.managed.join(getRequestUser(request, config)!, request.params.id, input.data.channel)
      return { ok: true }
    })
    routes.get(managerCallback, async (request, reply) => {
      reply.clearCookie(managerCookie, { path: managerCallback })
      const query = z.object({ code: z.string(), state: z.string() }).safeParse(request.query)
      const session = slack?.managed.returnSession(getRequestUser(request, config)!, request.cookies[managerCookie])
      const back = session ? baseUrl + "/sessions/" + encodeURIComponent(session) : baseUrl + "/"
      if (!slack || !query.success) return reply.redirect(back + "?bot_slack_error=Slack+authorization+cancelled")
      try {
        const result = await slack.managed.complete(getRequestUser(request, config)!, query.data.code, query.data.state, request.cookies[managerCookie])
        if ("url" in result) return reply.redirect(result.url)
        return reply.redirect(baseUrl + "/sessions/" + encodeURIComponent(result.sessionId) + "?bot_slack=connected")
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
    routes.get<{ Params: { id: string } }>("/api/integrations/slack/channels/:id", async (request, reply) => {
      reply.header("cache-control", "no-store")
      return { name: await slack.mentionedChannelName(getRequestUser(request, config)!, request.params.id) }
    })
    routes.get<{ Params: { id: string } }>("/api/integrations/slack/users/:id", async (request, reply) => {
      reply.header("cache-control", "no-store")
      return { name: await slack.mentionedUserName(getRequestUser(request, config)!, request.params.id) }
    })
    routes.get("/api/integrations/slack/avatar", async (request, reply) => {
      reply.header("cache-control", "no-store")
      return { avatarUrl: await slack.viewerAvatar(getRequestUser(request, config)!) }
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
      const { allowOrganization, sender } = await slack.messages.link(settings.installation, code, getRequestUser(request, config)!, allowTools, allowChannelTools)
      slack.announceLink(settings.installation, sender)
      return { ok: true, allowOrganization }
    })
    routes.post("/api/integrations/slack/sign-in", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const parsed = signInLink.safeParse(request.body)
      if (!parsed.success) throw invalidProfileLink()
      const { resuming } = await slack.confirmSignIn(parsed.data.token, getRequestUser(request, config)!)
      return { ok: true, resuming }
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
