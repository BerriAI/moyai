import { randomUUID } from "node:crypto"
import { z } from "zod"
import { registerKnowledge } from "./knowledge.js"
import { registerArtifacts } from "./artifacts.js"
import { registerGatewayModels } from "./gateway-models.js"
import { gatewayPermissions, manageGateway } from "../gateway/management.js"
import { catalogScopes } from "../gateway/catalog-scopes.js"
import { SignInRequired } from "../gateway/login.js"
import { AccountError } from "../auth/accounts.js"
import { sharingGroups } from "../runtime/sharing-groups.js"
import { GATEWAY_REQUEST_BYTES, NATIVE_DEFAULT_MODEL, SkillDraftSchema, SkillName, resourceId } from "@moyai/shared"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { scopeGatewayModels } from "../local-harnesses.js"
import type { FastifyInstance } from "fastify"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { Store } from "../db/store.js"
import { readSessionDefaults, resolveSessionDefaults } from "../session-defaults.js"
import { readHarnessPolicy, readYoloAllowed } from "../harness-policy.js"

export function registerCatalogRoutes(
  app: FastifyInstance,
  orchestrator: SessionOrchestrator,
  sandboxes: SandboxProvider,
  gateway: LiteLLMGateway,
  config: AppConfig,
  store: Store,
): void {
  registerArtifacts(app, config, gateway)
  registerKnowledge(app, config, gateway, store)
  registerGatewayModels(app, config, gateway)
  app.get("/api/harnesses", async (request, reply) => {
    const user = getRequestUser(request, config)
    const { disabled } = await readHarnessPolicy(store, user ? { userId: user.id, teamId: user.teamId, isAdmin: user.role === "admin" } : undefined, config)
    reply.header("cache-control", "private, no-store")
    return {
      harnesses: await orchestrator.listEnabledHarnesses(disabled),
      defaults: await resolveSessionDefaults(store, config, disabled),
      queuesFollowUps: orchestrator.queuesFollowUps,
      yoloAllowed: await readYoloAllowed(store),
    }
  })

  app.get("/api/blueprints", async (request) => {
    await orchestrator.sandboxRegistry.refreshIfStale()
    const user = getRequestUser(request, config)
    const teamId = user?.role === "admin" ? undefined : (user?.teamId ?? null)
    return {
      blueprints: orchestrator.listBlueprints(teamId),
    }
  })

  app.get("/api/models", async (request) => {
    const fallbackDefaultModel = !gateway.login ? (await readSessionDefaults(store)).modelId ?? undefined : undefined
    const existing = config.localWorkspace ? config.localHarnessAuthIds : []
    const userId = getRequestUser(request, config)?.id
    // After a model change the browser asks for a fresh list. Whichever replica answers drops
    // only this person's cached lists, so the change shows without waiting for the cache to expire.
    if (userId && (request.query as { fresh?: string } | undefined)?.fresh === "1") gateway.forgetModelCatalogs(userId)
    const models = await gateway.listModels(userId, undefined, undefined, {
      fallbackDefaultModel: fallbackDefaultModel === NATIVE_DEFAULT_MODEL ? undefined : fallbackDefaultModel,
    })
    return {
      models: existing.length ? [
        { id: NATIVE_DEFAULT_MODEL, name: "Agent’s configured model", provider: "local", harnessIds: existing },
        ...scopeGatewayModels(existing, models),
      ] : models,
    }
  })

  // Lazy lookup for effort pickers: levels the named model accepts, empty when
  // it takes none (or the gateway does not say).
  app.get("/api/models/efforts", async (request, reply) => {
    const query = z.object({ model: z.string().min(1).max(512) }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: "Name a model to look up." })
    reply.header("cache-control", "private, no-store")
    return {
      efforts: await gateway.supportedEfforts(query.data.model, getRequestUser(request, config)?.id) ?? [],
    }
  })

  // Browser and agent actions use the same schemas, role checks and gateway routes.
  app.post("/api/management", { bodyLimit: GATEWAY_REQUEST_BYTES }, async (request, reply) => {
    const user = getRequestUser(request, config)
    const login = gateway.login
    if (config.authMode !== "accounts" || !user || !login?.connectorRequest) {
      return reply.code(403).send({ error: "Connect a personal gateway account to manage resources." })
    }
    const { revision } = await login.account(user.id)
    return manageGateway(request.body,
      (path, init) => login.connectorRequest!(user.id, path, init, revision),
      reply, () => login.hasActiveGrant(user.id, revision), {
        enabled: true, team: Boolean(user.teamId), personalKey: !user.subject,
        tools: async id => await gateway.connectedMcpScope(user.id, revision, id)
          ? gateway.listMcpTools(user.id, id, revision) : [],
      })
  })

  // BYOK values stay out of the agent action schema, transcripts and tool responses.
  app.put("/api/integrations/mcps/:id/credential", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    const login = gateway.login
    if (config.authMode !== "accounts" || !user || !login?.connectorRequest) {
      return reply.code(403).send({ error: "Connect a personal gateway account first." })
    }
    const { id } = z.object({ id: resourceId }).parse(request.params)
    const body = z.object({ credential: z.string().trim().min(1).max(8192) }).strict().safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: "Enter a connector key." })
    const { revision } = await login.account(user.id)
    const allowed = await gatewayPermissions(
      (path, init) => login.connectorRequest!(user.id, path, init, revision),
      { enabled: true, team: Boolean(user.teamId), personalKey: !user.subject },
    )
    if (!allowed?.mcp.includes("disconnect")) return reply.code(403).send({ error: "Connector key changes are unavailable." })
    const response = await login.connectorRequest(user.id, "/v1/mcp/server/" + id + "/user-credential", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: body.data.credential, save: true }), signal: AbortSignal.timeout(10000),
    }, revision)
    if (!response.ok) {
      await response.body?.cancel()
      return reply.code(403).send({ error: "Gateway rejected this connector key." })
    }
    const result = z.object({ server_id: z.literal(id), has_credential: z.literal(true) }).safeParse(await response.json())
    if (!result.success) return reply.code(502).send({ error: "Couldn’t confirm the saved key." })
    return { saved: true }
  })

  // The OAuth client a vendor makes an admin register. Like BYOK keys, the
  // secret goes straight to the gateway and stays out of the agent action schema.
  app.put("/api/integrations/mcps/:id/oauth-client", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    const login = gateway.login
    if (config.authMode !== "accounts" || !user || !login?.connectorRequest) {
      return reply.code(403).send({ error: "Connect a personal gateway account first." })
    }
    const { id } = z.object({ id: resourceId }).parse(request.params)
    const secret = z.string().trim().min(1).max(8192)
    const body = z.object({ clientId: secret, clientSecret: secret }).strict().safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: "Enter the client ID and client secret." })
    const { revision } = await login.account(user.id)
    const send = (path: string, init: RequestInit = {}) =>
      login.connectorRequest!(user.id, path, { signal: AbortSignal.timeout(10000), ...init }, revision)
    const allowed = await gatewayPermissions(send, { enabled: true, team: Boolean(user.teamId), personalKey: !user.subject })
    if (!allowed?.mcp.includes("update")) return reply.code(403).send({ error: "Only a gateway admin can set up this connector." })

    // The gateway has no conditional update, so only one save per connector runs at
    // a time. An expiring claim, unlike a lock, holds no database connection meanwhile.
    const claim = "connector-oauth-client:" + id
    const owner = randomUUID()
    if (!await store.claimWebhookStart(claim, owner)) {
      return reply.code(409).send({ error: "Someone else is setting up this connector. Refresh in a moment." })
    }
    try {
      const stored = await send("/v1/mcp/server/" + id)
      if (!stored.ok) {
        await stored.body?.cancel()
        return reply.code(stored.status === 404 ? 404 : 502).send({ error: "Couldn’t load this connector from the gateway." })
      }
      const server = z.object({
        server_id: z.literal(id), needs_oauth_client: z.string().nullish(),
        credentials: z.object({ scopes: z.array(z.string()).nullish() }).nullish(),
      }).safeParse(await stored.json())
      if (!server.success) return reply.code(502).send({ error: "Couldn’t load this connector from the gateway." })
      // Replacing a working client signs everyone out, so this only fills in a missing one.
      const missing = server.data.needs_oauth_client
      if (!missing) return reply.code(409).send({ error: "This connector doesn’t need a client. Refresh to see its current state." })
      // Keep scopes an admin already chose. Servers added from Moyai have none stored.
      let scopes: string[] | undefined
      if (!server.data.credentials?.scopes?.length) {
        const client = (await gateway.listMcpCatalog(user.id, revision))?.find(entry => entry.name === missing)?.oauthClient
        if (!client) return reply.code(502).send({ error: "Couldn’t load this connector’s permissions from the gateway. Try again." })
        scopes = client.scopes
      }
      const response = await send("/v1/mcp/server", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ server_id: id, credentials: {
          client_id: body.data.clientId, client_secret: body.data.clientSecret, ...(scopes?.length && { scopes }),
        } }),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return reply.code(response.status === 403 ? 403 : 502).send({ error: "Gateway rejected this OAuth client." })
      }
      const result = z.object({ server_id: z.literal(id), needs_oauth_client: z.null().optional() }).safeParse(await response.json())
      if (!result.success) return reply.code(502).send({ error: "Couldn’t confirm the saved client. Refresh before trying again." })
      return { saved: true }
    } finally {
      await store.releaseWebhookStart(claim, owner)
    }
  })

  app.get("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { query, offset } = z.object({
      query: z.string().default(""), offset: z.coerce.number().int().nonnegative().default(0),
    }).parse(request.query)
    return gateway.skills.list(user.id, query, offset)
  })

  app.post("/api/skills", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return gateway.skills.publish(user.id, SkillDraftSchema.parse(request.body))
  })

  app.get("/api/skills/:name", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { name } = z.object({ name: SkillName }).parse(request.params)
    return gateway.skills.inspect(user.id, name)
  })

  // Who each skill and MCP server is shared with. Separate from the lists so they never wait on it.
  app.get("/api/catalog/scopes", async (request, reply) => {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const login = gateway.login
    if (!login) return reply.code(404).send({ error: "Sharing needs a personal gateway sign-in." })
    try {
      const { revision } = await login.account(user.id)
      const read = async (path: string) => {
        const init = { signal: AbortSignal.timeout(10000) }
        const response = await (login.connectorRequest
          ? login.connectorRequest(user.id, path, init, revision) : login.request(user.id, path, init, revision))
        if (response.ok) return response.json()
        await response.body?.cancel()
        if (response.status === 404) return undefined
        if (response.status === 401) throw new SignInRequired()
        throw new Error("The gateway did not share this")
      }
      return await catalogScopes(read, await sharingGroups(store, user.id, user.teamId))
    } catch (error) {
      if (error instanceof SignInRequired || error instanceof AccountError) throw error
      return reply.code(502).send({ error: "Could not load sharing from the AI gateway." })
    }
  })

  app.get("/api/runtime/status", async () => ({
    pool: await sandboxes.status(),
  }))
}
