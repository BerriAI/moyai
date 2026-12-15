import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { SlackPersonaStore, parseSlackThreadTarget } from "../slack/personas.js"
import type { SlackWorkspace } from "../slack/workspace.js"
import { WorkspaceError } from "../workspace/messages.js"
import { verifySessionControlRequest } from "./session-control.js"

const revision = z.string().uuid()
const credentials = z.object({
  revision: revision.nullable(),
  botToken: z.string().trim().max(4096).regex(/^xoxb-\S+$/),
  appToken: z.string().trim().max(4096).regex(/^xapp-\S+$/),
}).strict()
const link = z.object({ code: z.string().trim().regex(/^[A-Z0-9]{2,32}\.[a-f0-9]{32}$/), allowTools: z.boolean() }).strict()
const personaInput = z.object({
  name: z.string().trim().min(1).max(40),
  sessionId: z.string().trim().min(1),
  channels: z.array(z.string()).optional(),
  threads: z.array(z.string()).optional(),
  dms: z.boolean().optional(),
}).strict()

export function registerSlackRoutes(app: FastifyInstance, config: AppConfig, slack?: SlackWorkspace, store?: Store) {
  const personas = store ? new SlackPersonaStore(store) : undefined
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
    if (personas) {
      routes.get("/api/slack/personas", async () => ({ personas: await personas.list() }))
      routes.post("/api/slack/personas", async (request, reply) => {
        const user = getRequestUser(request, config)!
        const parsed = personaInput.safeParse(request.body)
        if (!parsed.success) throw new WorkspaceError("Provide persona name and sessionId.")
        const session = await store!.getSession(parsed.data.sessionId)
        if (!session || session.userId !== user.id) return reply.code(404).send({ error: "Session not found." })
        try {
          const persona = await personas.upsert({ ...parsed.data, userId: user.id })
          return reply.code(201).send({ persona })
        } catch (err) {
          throw new WorkspaceError(err instanceof Error ? err.message : "Could not save persona.", 409)
        }
      })
      routes.delete("/api/slack/personas/:sessionId", async (request, reply) => {
        const user = getRequestUser(request, config)!
        const { sessionId } = request.params as { sessionId: string }
        const ok = await personas.remove(sessionId, user.id)
        return reply.code(ok ? 200 : 404).send({ ok })
      })
    }
    if (!slack) {
      routes.get("/api/integrations/slack", async () => ({ bot: null, workspace: null }))
      routes.get("/api/admin/integrations/slack", async () => {
        throw new WorkspaceError("Configure PostgreSQL to save workspace integrations.", 503)
      })
      return
    }
    routes.get("/api/admin/integrations/slack", async () => {
      return slack.status()
    })
    routes.put("/api/admin/integrations/slack", { bodyLimit: 12_288, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const parsed = credentials.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Enter the bot (xoxb-) and app-level (xapp-) tokens from the same Slack app.")
      const { revision, botToken, appToken } = parsed.data
      return slack.change(revision, { botToken, appToken })
    })
    routes.delete("/api/admin/integrations/slack", async request => {
      const parsed = z.object({ revision }).strict().safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Refresh Slack settings and try again.")
      return slack.change(parsed.data.revision, null)
    })
    routes.get("/api/integrations/slack", async () => {
      const settings = await slack.current()
      return { bot: settings?.bot ?? null, workspace: settings?.workspace ?? null }
    })
    routes.post("/api/integrations/slack/link", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async request => {
      const settings = await slack.current()
      if (!settings) throw new WorkspaceError("Connect a Slack workspace first.")
      const parsed = link.safeParse(request.body)
      if (!parsed.success) throw new WorkspaceError("Paste the private code from your Slack DM.")
      await slack.messages.link(settings.installation, parsed.data.code, getRequestUser(request, config)!, parsed.data.allowTools)
      return { ok: true }
    })
  })

  if (!store || !personas) return

  // Sandbox-internal Slack bot control plane (authenticated by per-session signed MOYAI_CONTROL_TOKEN).
  app.register(async internal => {
    internal.setErrorHandler((error, _request, reply) => {
      if (error instanceof WorkspaceError) return reply.code(error.statusCode).send({ error: error.message })
      const status = (error as { statusCode?: number }).statusCode ?? 500
      return reply.code(status).send({ error: error instanceof Error ? error.message : "Slack request failed." })
    })

    const auth = async (request: Parameters<typeof verifySessionControlRequest>[0]) => {
      const verified = await verifySessionControlRequest(request, config, store)
      if (!verified) throw new WorkspaceError("Invalid or expired session control token.", 401)
      return verified
    }

    const resolveChannels = async (rawChannels: string[] | undefined): Promise<string[]> => {
      const items = (rawChannels ?? []).map((c) => c.trim()).filter(Boolean)
      if (!items.length || !slack || !(await slack.current())) return items
      const out: string[] = []
      for (const ch of items) {
        const resolved = await slack.resolveChannelTarget(ch)
        out.push(resolved.id)
      }
      return out
    }

    const normalizeThreads = (rawThreads: string[] | undefined): string[] => {
      return (rawThreads ?? [])
        .map((t) => {
          const parsed = parseSlackThreadTarget(t)
          if (!parsed) throw new WorkspaceError(`Invalid Slack thread target '${t}'. Pass a Slack message link or <channelId>:<ts>.`, 400)
          return parsed
        })
    }

    internal.post("/api/internal/slack/start", async (request, reply) => {
      const { caller } = await auth(request)
      const body = z.object({
        name: z.string().trim().min(1).max(40),
        channels: z.array(z.string()).optional(),
        threads: z.array(z.string()).optional(),
        dms: z.boolean().optional(),
      }).strict().safeParse(request.body)
      if (!body.success) throw new WorkspaceError("Provide persona name and optional channels/threads/dms.", 400)
      const existing = await personas.getBySession(caller.id)
      if (existing && existing.name.toLowerCase() !== body.data.name.toLowerCase()) {
        throw new WorkspaceError(`This session is already the bot '${existing.name}'. Run 'moyai slack stop' first to change.`, 409)
      }
      const channels = await resolveChannels(body.data.channels)
      const threads = normalizeThreads(body.data.threads)
      try {
        const persona = await personas.upsert({
          name: body.data.name,
          sessionId: caller.id,
          userId: caller.userId,
          channels,
          threads,
          dms: body.data.dms,
        })
        return reply.code(201).send({ persona })
      } catch (err) {
        throw new WorkspaceError(err instanceof Error ? err.message : "Could not start Slack persona.", 409)
      }
    })

    internal.post("/api/internal/slack/listen", async (request) => {
      const { caller } = await auth(request)
      const existing = await personas.getBySession(caller.id)
      if (!existing) throw new WorkspaceError("This session is not a Slack bot yet. Run 'moyai slack start <name> [targets...]' first.", 400)
      const body = z.object({
        channels: z.array(z.string()).optional(),
        threads: z.array(z.string()).optional(),
        dms: z.boolean().optional(),
      }).strict().safeParse(request.body)
      if (!body.success) throw new WorkspaceError("Provide channels, threads, or dms to listen to.", 400)
      const channels = await resolveChannels(body.data.channels)
      const threads = normalizeThreads(body.data.threads)
      const persona = await personas.upsert({
        name: existing.name,
        sessionId: caller.id,
        userId: caller.userId,
        channels,
        threads,
        dms: body.data.dms ? true : existing.dms,
      })
      return { persona }
    })

    internal.post("/api/internal/slack/unlisten", async (request) => {
      const { caller } = await auth(request)
      const body = z.object({
        channels: z.array(z.string()).optional(),
        threads: z.array(z.string()).optional(),
        dms: z.boolean().optional(),
      }).strict().safeParse(request.body)
      if (!body.success) throw new WorkspaceError("Provide channels, threads, or dms to unlisten.", 400)
      const channels = await resolveChannels(body.data.channels).catch(() => body.data.channels ?? [])
      const persona = await personas.unlisten(caller.id, {
        channels: [...new Set([...(body.data.channels ?? []), ...channels])],
        threads: body.data.threads,
        dms: body.data.dms,
      }, caller.userId)
      if (!persona) throw new WorkspaceError("This session is not a Slack bot.", 404)
      return { persona }
    })

    internal.get("/api/internal/slack/status", async (request) => {
      const { caller } = await auth(request)
      const persona = await personas.getBySession(caller.id)
      return { persona }
    })

    internal.get("/api/internal/slack/who", async (request) => {
      await auth(request)
      return { personas: await personas.list() }
    })

    internal.post("/api/internal/slack/say", async (request) => {
      const { caller } = await auth(request)
      if (!slack) throw new WorkspaceError("Slack workspace integration is not configured.", 503)
      const body = z.object({
        channel: z.string().trim().min(1),
        threadTs: z.string().trim().optional(),
        text: z.string().min(1).max(40_000),
      }).strict().safeParse(request.body)
      if (!body.success) throw new WorkspaceError("Provide channel and text to post to Slack.", 400)
      return slack.postAsPersona(caller.id, body.data)
    })

    internal.post("/api/internal/slack/history", async (request) => {
      await auth(request)
      if (!slack) throw new WorkspaceError("Slack workspace integration is not configured.", 503)
      const body = z.object({
        channel: z.string().trim().min(1),
        threadTs: z.string().trim().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }).strict().safeParse(request.body)
      if (!body.success) throw new WorkspaceError("Provide channel and optional threadTs/limit.", 400)
      const messages = await slack.getHistory(body.data)
      return { messages }
    })

    internal.get("/api/internal/slack/files/:fileId", async (request, reply) => {
      await auth(request)
      if (!slack) throw new WorkspaceError("Slack workspace integration is not configured.", 503)
      const { fileId } = request.params as { fileId: string }
      const downloaded = await slack.downloadFile(fileId)
      reply.header("content-type", downloaded.mimetype)
      reply.header("x-slack-file-name", encodeURIComponent(downloaded.name))
      return reply.send(downloaded.data)
    })

    internal.post("/api/internal/slack/stop", async (request) => {
      const { caller } = await auth(request)
      const ok = await personas.remove(caller.id, caller.userId)
      return { ok }
    })
  })
}
