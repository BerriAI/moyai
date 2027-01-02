import { createHmac, randomUUID } from "node:crypto"
import { trace } from "@opentelemetry/api"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { ConnectionSchema, IntegrationProviderSchema, McpServerId, annotateInstalled, mergeConnectorCatalog, type Automation, type IntegrationProvider } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { ConnectorOAuthError, type ConnectorOAuth } from "../gateway/connector-oauth.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { AccountError } from "../auth/accounts.js"
import type { A2AGatewayOptions } from "../gateway/a2a-gateway.js"
import { listGatewayAgents } from "../gateway/agents.js"
import { SignInRequired } from "../gateway/login.js"
import { stripTrailingSlashes } from "@moyai/core"
import type { AutomationScheduler } from "./automations.js"
import { getRequestUser, isUserScopedAuth } from "../auth/auth.js"
import { equalSecret } from "../git-providers/secret.js"
import { botStore } from "../plugins/bots/store.js"

const MAX_WEBHOOK_PROMPT = 20_000

export function hookVerificationRequired(config: AppConfig): boolean {
  return config.authMode !== "dev" || [config.githubOrganization, config.githubAppId, config.githubAppSlug, config.githubAppPrivateKey].some(Boolean)
}

export { equalSecret }

export function captureWebhookBodies(hooks: FastifyInstance) {
  const rawBodies = new WeakMap<FastifyRequest, Buffer>()
  const parseJson = hooks.getDefaultJsonParser("error", "error")
  hooks.removeContentTypeParser("application/json")
  hooks.addContentTypeParser<Buffer>("application/json", { parseAs: "buffer" }, (request, body, done) => {
    rawBodies.set(request, body)
    parseJson(request, body.toString("utf8"), done)
  })
  return rawBodies
}

// Reject malformed or stale requests before looking up a workspace signing secret.
export function slackSignatureVerifier(request: FastifyRequest, rawBody: Buffer | undefined) {
  const timestamp = request.headers["x-slack-request-timestamp"]
  const signature = request.headers["x-slack-signature"]
  if (!rawBody || typeof timestamp !== "string" || !/^\d+$/.test(timestamp) || typeof signature !== "string" || !/^v0=[a-f0-9]{64}$/.test(signature)) return
  const seconds = Number(timestamp)
  if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return
  return (secret: string) => {
    const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:`).update(rawBody).digest("hex")}`
    return equalSecret(signature, expected)
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// The page a connector OAuth hand-off lands on. Plain HTML with no external
// resources: from Slack the person just closes the tab, from the web app the
// link leads back. With `connectedId` it also tells any open Moyai tab that
// the sign-in finished. Only the web app's own sign-in window is closed: a
// fresh tab with one history entry would close too and hide this page. A
// failed attempt in that window gets `retryUrl`: the app behind it must not
// navigate a window that may be mid sign-in, so the retry lives on this page.
function connectorResultPage(heading: string, detail: string, ok: boolean, backUrl: string, connectedId?: string, close = false, retryUrl?: string): string {
  const esc = (value: string) => value.replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(heading)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{font-family:system-ui,sans-serif;background:#101114;color:#e8e9eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
main{text-align:center;max-width:26rem;padding:2rem}
.badge{width:56px;height:56px;border-radius:50%;margin:0 auto 1rem;display:flex;align-items:center;justify-content:center;font-size:26px;background:${ok ? "#173527;color:#3fcf8e" : "#3a1d1d;color:#f08080"}}
p{color:#9a9ba1;font-size:.92rem;line-height:1.5}
a{display:inline-block;margin-top:1.1rem;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;font-size:.92rem;padding:.6rem 1.2rem;border-radius:.5rem}</style></head>
<body><main><div class="badge">${ok ? "✓" : "✕"}</div><h1>${esc(heading)}</h1><p>${esc(detail)}</p>
${retryUrl ? `<a href="${esc(retryUrl)}">Try again</a>` : `<a href="${esc(backUrl)}">Back to Connectors</a>`}</main>${connectedId === undefined ? "" : `<script>
try{new BroadcastChannel("moyai-connector").postMessage({serverId:${JSON.stringify(connectedId).replace(/</g, "\\u003c")}})}catch{}${close ? "\nwindow.close()" : ""}</script>`}</body></html>`
}

function collectStringValues(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out)
  } else if (isRecord(value)) {
    for (const entry of Object.values(value)) collectStringValues(entry, out)
  }
  return out
}

export function matchesAutomationTrigger(
  auto: Automation,
  provider: IntegrationProvider,
  body: Record<string, unknown>,
): boolean {
  if (!auto.enabled || auto.triggerType !== "webhook" || auto.webhookProvider !== provider) return false
  const filter = auto.triggerFilter
  if (!filter) return true
  const eventObj = isRecord(body.event) ? body.event : null
  if (filter.channelId) {
    const channel = typeof eventObj?.channel === "string"
      ? eventObj.channel
      : typeof body.channelId === "string"
        ? body.channelId
        : null
    if (channel !== filter.channelId) return false
  }
  if (filter.eventType) {
    const eventType = typeof eventObj?.type === "string"
      ? eventObj.type
      : typeof body.event === "string"
        ? body.event
        : typeof body.type === "string"
          ? body.type
          : null
    if (eventType !== filter.eventType) return false
  }
  if (filter.textContains) {
    const haystack = typeof eventObj?.text === "string"
      ? eventObj.text
      : collectStringValues(body).join("\n")
    if (!haystack.toLowerCase().includes(filter.textContains.toLowerCase())) return false
  }
  return true
}
export function registerIntegrationRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  gateway: LiteLLMGateway,
  connectorFlow?: ConnectorOAuth,
  a2aGateway?: A2AGatewayOptions,
): void {
  app.get("/api/integrations/agents", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const login = gateway.login
    if (!login?.connectorRequest) return { agents: [] }
    try {
      const { revision } = await login.account(user.id)
      const agents = await listGatewayAgents((path, init) => login.connectorRequest!(user.id, path, init, revision),
        await a2aGateway?.localAgents())
      return { agents }
    } catch (error) {
      if (error instanceof SignInRequired || error instanceof AccountError) throw error
      return reply.status(502).send({ error: "Could not load gateway agents. Check your gateway access and try again." })
    }
  })

  // 1. Agent tools: MCP servers registered on the LiteLLM / AI Gateway
  app.get<{ Querystring: { botId?: string } }>("/api/integrations/mcps", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    try {
      const { botId } = request.query
      const bot = botId ? await botStore(store).getBot(botId) : undefined
      if (botId && bot?.ownerId !== user.id) return reply.status(404).send({ error: "Bot not found." })
      const selection = bot?.mcpAccess
      const [servers, entries] = await Promise.all([
        gateway.listMcpServers(user.id),
        // A bot's tool picker only needs installed servers.
        botId ? undefined : gateway.listMcpCatalog(user.id),
      ])
      const installed = Array.isArray(selection)
        ? servers.filter(server => selection.some(entry => entry.serverId === server.id)) : servers
      if (connectorFlow) await connectorFlow.decorateAuthStatus(user.id, installed)
      // `catalog` is absent (not empty) when the gateway has no catalog, so the page shows installed servers only.
      const mcps = entries ? annotateInstalled(installed, entries) : installed
      return {
        mcps, ...(entries && { catalog: mergeConnectorCatalog(entries, installed) }),
        ...await gateway.endpoints(),
      }
    } catch (error) {
      if (error instanceof SignInRequired || error instanceof AccountError) throw error
      return reply.status(502).send({
        error: "Could not load MCP servers from the AI gateway. Check its URL, availability, and MCP access permissions, then retry.",
      })
    }
  })

  if (connectorFlow) {
    app.get<{ Params: { serverId: string } }>("/api/integrations/mcps/:serverId/tools", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.status(401).send({ error: "Not authenticated" })
      const serverId = McpServerId.parse(request.params.serverId)
      try {
        const server = await connectorFlow.visibleServer(user.id, serverId)
        if (!server) return reply.status(404).send({ error: "Connector unavailable." })
        await connectorFlow.decorateAuthStatus(user.id, [server])
        if (server.userConnection === "needed") {
          return reply.status(403).send({ error: "Connect this account in Connectors first." })
        }
        return { tools: await gateway.listMcpTools(user.id, serverId) }
      } catch (error) {
        if (error instanceof SignInRequired || error instanceof AccountError) throw error
        return reply.status(502).send({ error: "Couldn’t load this connector’s tools. Check your connection and retry." })
      }
    })

    // With a retry link on the page, the text points at it: Connect only brings this window forward.
    const page = (heading: string, detail: string, ok: boolean, connectedId?: string, close = false, retryUrl?: string) =>
      connectorResultPage(heading,
        retryUrl ? detail.replace(/(?:You can retry|Start again|Try again) from the Connect button\.|then use the Connect button again\./, match =>
          match.startsWith("then") ? "then try again below." : "Try again below.") : detail,
        ok, `${stripTrailingSlashes(config.publicUrl)}/connectors`, connectedId, close, retryUrl)
    // A lapsed or unchecked gateway sign-in would otherwise leave the sign-in window on a bare error.
    const signInLapsed = "Your gateway sign-in could not be checked. Try again below, or sign in to Moyai again if this keeps happening."
    // The sign-in window's own way to start over after a failure.
    const retryInWindow = (serverId: string) => `${connectorFlow.connectUrl(serverId)}?popup=1`
    // Browser routes for a connector's per-user OAuth. The person must already
    // be signed in to Moyai; the sealed state binds the flow to their account.
    app.get("/api/integrations/connectors/:serverId/oauth/start", async (request, reply) => {
      const user = getRequestUser(request, config)
      const { serverId } = request.params as { serverId: string }
      const popup = (request.query as Record<string, unknown>).popup === "1"
      if (!user) {
        return reply.status(401).type("text/html").send(page(
          "Sign in to Moyai first", "Open Moyai in this browser, sign in, then use the Connect button again.", false,
          undefined, false, popup ? retryInWindow(serverId) : undefined))
      }
      try {
        return await reply.redirect(await connectorFlow.begin(user.id, serverId, popup))
      } catch (error) {
        if (error instanceof SignInRequired) {
          if (!popup) throw error
          return reply.status(401).type("text/html").send(page(
            "Could not start the connector sign-in", signInLapsed, false, undefined, false, retryInWindow(serverId)))
        }
        const known = error instanceof ConnectorOAuthError || error instanceof AccountError
        // Only a gateway failure is worth trying again; the known ones need something else to change first.
        return reply.status(known ? error.statusCode : 502).type("text/html").send(page(
          "Could not start the connector sign-in",
          known ? error.message : "The AI gateway could not begin authorization. Try again or contact your gateway admin.",
          false, undefined, false, popup && !known ? retryInWindow(serverId) : undefined))
      }
    })

    app.get(connectorFlow.callbackPath, async (request, reply) => {
      const user = getRequestUser(request, config)
      const query = request.query as Record<string, unknown>
      if (!user) {
        const lapsed = typeof query.state === "string" && query.state ? connectorFlow.describe(undefined, query.state) : null
        return reply.status(401).type("text/html").send(page(
          "Sign in to Moyai first", "Open Moyai in this browser, sign in, then use the Connect button again.", false,
          undefined, false, lapsed?.popup ? retryInWindow(lapsed.serverId) : undefined))
      }
      // Only this person's own sign-in is theirs to retry; another account's state describes nothing here.
      const attempt = typeof query.state === "string" && query.state ? connectorFlow.describe(user.id, query.state) : null
      const retry = attempt?.popup ? retryInWindow(attempt.serverId) : undefined
      const sendError = (status: number, detail: string) =>
        reply.status(status).type("text/html").send(page("Connector not connected", detail, false, undefined, false, retry))
      if (typeof query.error === "string" && query.error) {
        return sendError(400, "The provider declined authorization. You can retry from the Connect button.")
      }
      if (typeof query.code !== "string" || !query.code || query.code.length > 4096
        || typeof query.state !== "string" || !query.state) {
        return sendError(400, "The sign-in response was incomplete. Start again from the Connect button.")
      }
      try {
        const { server, popup } = await connectorFlow.complete(user.id, query.code, query.state)
        return reply.type("text/html").send(page(
          `${server.name} connected`, "You can close this tab and head back to your conversation.", true, server.id, popup))
      } catch (error) {
        if (error instanceof SignInRequired) {
          if (!retry) throw error
          return sendError(401, signInLapsed)
        }
        const known = error instanceof ConnectorOAuthError || error instanceof AccountError
        return sendError(known ? error.statusCode : 502,
          known ? error.message : "The AI gateway could not finish authorization. Try again from the Connect button.")
      }
    })
  }

  app.get("/api/integrations/triggers/status", async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
    const verificationRequired = hookVerificationRequired(config)
    return {
      verificationRequired,
      triggers: (["slack", "webhook"] as const).map((provider) => {
        const configured = Boolean(provider === "slack" ? config.slackSigningSecret : config.webhookSecret)
        return {
          provider,
          configured,
          verification: provider === "slack" ? "slack-signature" : "bearer-token",
          endpoint: `${config.publicUrl.replace(/\/+$/, "")}/hooks/${provider}`,
          accepting: configured || !verificationRequired,
        }
      }),
    }
  })

  // 2. Trigger hook connections (Slack mention + Webhook)
  app.get("/api/connections", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { connections: await store.listConnections(user.id) }
  })

  app.post("/api/connections", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const now = new Date().toISOString()
    const body = (request.body ?? {}) as Record<string, unknown>
    const conn = ConnectionSchema.parse({
      id: isUserScopedAuth(config) ? `conn-${randomUUID()}` : body.id ?? `conn-${randomUUID()}`,
      provider: body.provider,
      scope: body.scope ?? "user",
      ownerId: user.id,
      displayName: body.displayName ?? String(body.provider),
      status: "connected",
      metadata: body.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    })
    await store.upsertConnection(conn)
    return reply.status(201).send({ connection: conn })
  })

  app.delete("/api/connections/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    if (isUserScopedAuth(config) && !(await store.listConnections(user.id)).some((item) => item.id === id)) {
      return reply.status(404).send({ error: "Connection not found" })
    }
    const ok = await store.deleteConnection(id)
    return reply.status(ok ? 200 : 404).send({ ok })
  })
}

/**
 * Deduplicated trigger hooks for agents:
 * - POST /hooks/slack   (Slack URL verification + app_mention events)
 * - POST /hooks/webhook (generic webhook trigger)
 */
export function registerWebhookTrigger(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  scheduler: AutomationScheduler,
): void {
  // Keep raw-body parsing local to hooks; all other API routes retain Fastify's parser.
  app.register(async (hooks) => {
    const rawBodies = captureWebhookBodies(hooks)

    hooks.post("/hooks/:provider", async (request, reply) => {
      const { provider } = request.params as { provider: string }
      const parsedProvider = IntegrationProviderSchema.safeParse(provider)
      if (!parsedProvider.success) {
        return reply
          .status(400)
          .send({ error: `Unsupported hook '${provider}'. Supported hooks: slack, webhook` })
      }

      const secret = parsedProvider.data === "slack" ? config.slackSigningSecret : config.webhookSecret
      if (!secret && hookVerificationRequired(config)) {
        return reply.status(503).send({ error: "This trigger's request verification is not configured." })
      }
      if (secret) {
        const authorized = parsedProvider.data === "slack"
          ? slackSignatureVerifier(request, rawBodies.get(request))?.(secret)
          : typeof request.headers.authorization === "string" && equalSecret(request.headers.authorization, `Bearer ${secret}`)
        if (!authorized) return reply.status(401).send({ error: "Invalid trigger credentials or signature." })
      }

      if (!isRecord(request.body)) return reply.status(400).send({ error: "Expected a JSON object." })
      const body = request.body

      // Slack signs URL verification requests, too.
      if (parsedProvider.data === "slack" && body.type === "url_verification") {
        if (typeof body.challenge !== "string" || !body.challenge) return reply.status(400).send({ error: "Invalid Slack verification challenge." })
        return reply.status(200).send({ challenge: body.challenge })
      }

      // Only a complete Events API app_mention envelope can start an automation.
      if (
        parsedProvider.data === "slack" &&
        (body.type !== "event_callback" || !isRecord(body.event) || body.event.type !== "app_mention" || typeof body.event_id !== "string" || !body.event_id)
      ) {
        return reply.status(200).send({ ok: true, ignored: true })
      }

      // Slack's event ID is signed inside the body; unsigned headers must not bypass deduplication.
      const deliveryId = parsedProvider.data === "slack" ? String(body.event_id) : String(
        request.headers["x-webhook-id"] ??
          request.headers["x-delivery-id"] ??
          randomUUID(),
      )

      const isNew = await store.recordWebhookDelivery(deliveryId, parsedProvider.data)
      const activeSpan = trace.getActiveSpan()
      activeSpan?.setAttributes({
        "moyai.hook.provider": parsedProvider.data,
        "moyai.hook.delivery_id": deliveryId,
        "moyai.hook.deduplicated": !isNew,
      })
      if (!isNew) {
        return reply.status(200).send({ ok: true, deduplicated: true, deliveryId })
      }

      const automations = await store.listAutomations()
      const triggered: string[] = []
      for (const auto of automations) {
        // Automations with a dedicated per-automation webhook token are triggered via POST /hooks/automations/:id.
        if (parsedProvider.data === "webhook" && auto.webhookToken) continue
        if (matchesAutomationTrigger(auto, parsedProvider.data, body)) {
          try {
            const sessionId = await scheduler.trigger(auto, JSON.stringify(body), undefined, false, true)
            if (sessionId) triggered.push(sessionId)
          } catch (error) {
            app.log.error({ err: error, automationId: auto.id }, "Webhook automation trigger failed")
          }
        }
      }
      activeSpan?.setAttribute("moyai.hook.triggered_count", triggered.length)
      return { ok: true, deduplicated: false, deliveryId, triggeredSessions: triggered }
    })

    // Per-automation scoped webhook endpoint: authenticates with the automation's own bearer token
    // and triggers only that automation (eliminating cross-user webhook fan-out).
    hooks.post("/hooks/automations/:id", async (request, reply) => {
      const { id } = request.params as { id: string }
      const auto = await store.getAutomation(id)
      if (!auto || !auto.enabled || auto.triggerType !== "webhook" || auto.webhookProvider !== "webhook" || !auto.webhookToken) {
        return reply.status(404).send({ error: "Automation webhook not found." })
      }
      const auth = request.headers.authorization
      if (typeof auth !== "string" || !equalSecret(auth, `Bearer ${auto.webhookToken}`)) {
        return reply.status(401).send({ error: "Invalid automation webhook token." })
      }
      if (!isRecord(request.body)) return reply.status(400).send({ error: "Expected a JSON object." })
      const { prompt: rawPrompt, ...event } = request.body
      if (rawPrompt !== undefined && rawPrompt !== null && typeof rawPrompt !== "string") {
        return reply.status(400).send({ error: "prompt must be a string." })
      }
      const requestPrompt = typeof rawPrompt === "string" ? rawPrompt.trim() : ""
      if (requestPrompt.length > MAX_WEBHOOK_PROMPT) {
        return reply.status(400).send({ error: `prompt must be at most ${MAX_WEBHOOK_PROMPT} characters.` })
      }
      const body = request.body
      const rawDelivery = String(request.headers["x-webhook-id"] ?? request.headers["x-delivery-id"] ?? randomUUID())
      // A newline cannot appear in an HTTP delivery header, so a shared
      // webhook ID can never occupy a scoped delivery's receipt.
      const deliveryKey = `hook:automation:${auto.id}\n${rawDelivery}`
      const claim = `pending:\n${deliveryKey}`
      const owner = randomUUID()
      if (!await store.claimWebhookStart(claim, owner)) {
        if (await store.hasWebhookDelivery(deliveryKey)) {
          return { ok: true, deduplicated: true, deliveryId: rawDelivery }
        }
        return reply.status(503).send({ ok: false, deliveryId: rawDelivery, pending: true })
      }
      try {
        if (await store.hasWebhookDelivery(deliveryKey)) {
          return { ok: true, deduplicated: true, deliveryId: rawDelivery }
        }
        if (!matchesAutomationTrigger(auto, "webhook", body)) {
          await store.recordWebhookDelivery(deliveryKey, "automation_webhook")
          return { ok: true, deduplicated: false, deliveryId: rawDelivery, ignored: true, triggeredSessions: [] }
        }
        // Admission serializes identical operation keys across replicas. Only
        // acknowledge a duplicate after the original task has committed.
        const receipt: NonNullable<Parameters<AutomationScheduler["trigger"]>[6]> = { key: deliveryKey }
        const sessionId = await scheduler.trigger(
          auto, Object.keys(event).length ? JSON.stringify(event) : undefined, deliveryKey, false, true, undefined, receipt,
          requestPrompt || undefined,
        )
        if (!sessionId && !receipt.result) {
          return reply.status(503).send({ ok: false, deduplicated: false, deliveryId: rawDelivery, triggeredSessions: [] })
        }
        return {
          ok: true, deduplicated: receipt.result === "duplicate", deliveryId: rawDelivery,
          triggeredSessions: sessionId ? [sessionId] : [],
        }
      } finally {
        await store.releaseWebhookStart(claim, owner)
      }
    })
  })
}
