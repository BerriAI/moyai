import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { SignInRequired } from "../gateway/login.js"
import { accountCallback } from "../slack/accounts.js"
import type { SlackWorkspace } from "../slack/workspace.js"
import { invalidProfileLink, WorkspaceError } from "../workspace/messages.js"

const oauthStateCookie = "moyai_slack_oauth_state"
const accountCookie = "moyai_slack_account_state"
const revision = z.string().uuid()
const appCredentials = z.object({
  revision: revision.nullable(),
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().trim().max(4096).optional(),
  signingSecret: z.string().trim().max(4096).optional(),
}).strict()
const link = z.object({ code: z.string().trim().regex(/^[A-Z0-9]{2,32}\.[a-f0-9]{32}$/), allowTools: z.boolean() }).strict()
const profileLink = z.object({ token: z.string().max(1024).regex(/^[\w-]+\.[\w-]+$/) }).strict()

function readProfileLink(body: unknown) {
  const parsed = profileLink.safeParse(body)
  if (!parsed.success) throw invalidProfileLink()
  return parsed.data.token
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
    events.post("/hooks/slack/events", { bodyLimit: 131_072 }, async (request, reply) => {
      if (!slack) return reply.code(401).send({ error: "Slack integration is not configured." })
      const verified = await slack.verifySignature(request.headers, rawBodies.get(request))
      if (!verified) return reply.code(401).send({ error: "Invalid Slack signature." })
      const body = request.body
      if (isRecord(body) && body.type === "url_verification" && typeof body.challenge === "string") {
        return { challenge: body.challenge }
      }
      if (verified.settings?.botToken && isRecord(body) && body.type === "event_callback") {
        void slack.handleEvent(body, verified.settings).catch(() => {})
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
      const status = await slack.accounts.status(settings.installation, getRequestUser(request, config)!)
      return { available: true, bot: settings.bot ?? null, workspace: settings.workspace ?? null, ...status }
    })
    routes.post("/api/integrations/slack/oauth/start", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
      const options = z.object({ allowTools: z.boolean().default(false) }).strict().safeParse(request.body ?? {})
      if (!options.success) throw new WorkspaceError("Check your Slack account settings.")
      const { url, stateCookie } = await slack.accounts.start(getRequestUser(request, config)!, options.data.allowTools)
      reply.setCookie(accountCookie, stateCookie, {
        httpOnly: true, sameSite: "lax", secure: secureCookie, path: accountCallback, maxAge: 600,
      })
      return { url }
    })
    routes.get(accountCallback, async (request, reply) => {
      reply.clearCookie(accountCookie, { path: accountCallback })
      reply.header("referrer-policy", "no-referrer")
      const parsed = z.object({ code: z.string().min(1), state: z.string().min(1) }).safeParse(request.query)
      const failed = `${baseUrl}/?slack_account=failed`
      if (!parsed.success) return reply.redirect(failed)
      try {
        const { code, state } = parsed.data
        await slack.accounts.complete(getRequestUser(request, config)!, code, state, request.cookies[accountCookie])
        return reply.redirect(`${baseUrl}/?slack_account=linked`)
      } catch {
        return reply.redirect(failed)
      }
    })
    routes.delete("/api/integrations/slack/link", async request => {
      const parsed = z.object({ senderId: z.string().regex(/^[A-Z0-9]{2,32}$/), revision: z.string().min(1) }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh your Slack account and try again.")
      await slack.accounts.unlink(getRequestUser(request, config)!, parsed.data.senderId, parsed.data.revision)
      return { ok: true }
    })
    routes.post("/api/integrations/slack/link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const settings = await slack.current()
      if (!settings?.botToken) throw new WorkspaceError("Connect a Slack workspace first.")
      const parsed = link.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Paste the private code from your Slack DM.")
      await slack.messages.link(settings.installation, parsed.data.code, getRequestUser(request, config)!, parsed.data.allowTools)
      return { ok: true }
    })
    routes.post("/api/integrations/slack/profile-link/preview", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      return slack.confirmProfileLink(readProfileLink(request.body))
    })
    routes.post("/api/integrations/slack/profile-link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      await slack.confirmProfileLink(readProfileLink(request.body), getRequestUser(request, config)!)
      return { ok: true }
    })
  })
}
