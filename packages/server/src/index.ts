import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve, dirname, sep } from "node:path"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { fileURLToPath } from "node:url"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyCookie from "@fastify/cookie"
import fastifyCors from "@fastify/cors"
import fastifyRateLimit from "@fastify/rate-limit"
import websocket from "@fastify/websocket"
import pg from "pg"
import { ZodError } from "zod"
import { loadConfig, type AppConfig } from "./config.js"
import { readSessionDefaults } from "./session-defaults.js"
import { initTelemetry, observePostgresPool, registerHttpTelemetry, shutdownTelemetry } from "./telemetry.js"
import { readTelemetryEnabled, startHeartbeat } from "./telemetry/index.js"
import { MemoryStore, PostgresStore, type Store } from "./db/store.js"
import { LocalStore } from "./db/local-store.js"
import { recoverLocalSessions } from "./runtime/local-recovery.js"
import { assertCheckpointStorage, createCheckpointStorage, createUploadBucket, type CheckpointStorage } from "./runtime/storage.js"
import { createCheckpointPool, PostgresCheckpointStore, registerPostgresCheckpointRelay } from "./runtime/checkpoint-postgres.js"
import { checkpointSecret, verifyCheckpointSignature } from "./runtime/checkpoint-auth.js"
import { createSandboxProvider, waitForSandboxController, type SandboxProvider } from "./runtime/opensandbox.js"
import { readSandboxPoolsConfig } from "./runtime/sandbox-pools.js"
import { SandboxRegistry } from "./runtime/sandbox-registry.js"
import { PluginRegistry } from "./runtime/plugin-registry.js"
import type { TurnHooks } from "./runtime/turn-hooks.js"
import { pluginSourceAllowed } from "./runtime/plugin-sources.js"
import { PARTICIPATED_LIMIT, SessionOrchestrator } from "./runtime/lifecycle.js"
import { GatewayLogin, type SessionLogin } from "./gateway/login.js"
import { Accounts } from "./auth/accounts.js"
import { AccountLogin } from "./auth/account-login.js"
import { SsoConfiguration } from "./auth/sso.js"
import { extractGatewayRelayTraceparent, registerGatewayRelay, rewriteArtifactUploadUrl } from "./routes/gateway-relay.js"
import { ConnectorOAuth } from "./gateway/connector-oauth.js"
import { LiteLLMGateway } from "./gateway/litellm.js"
import { syncBotAgents } from "./gateway/agents.js"
import { BotKnowledge } from "./gateway/bot-knowledge.js"
import { GatewaySettings } from "./gateway/settings.js"
import { HookRunner, stripTrailingSlashes } from "@moyai/core"
import { GatewaySpendClient } from "./gateway/spend.js"
import { UsageAnalyticsService } from "./analytics/usage.js"
import { registerAnalyticsRoutes } from "./routes/analytics.js"
import { registerAuthRoutes } from "./routes/auth.js"
import { registerPageUsageRoutes } from "./routes/page-usage.js"
import { registerSessionDefaultsRoutes, registerSettingsRoutes } from "./routes/settings.js"
import { registerRuntimeSettingsRoutes } from "./routes/runtime-settings.js"
import { registerAppSettingsRoutes, registerPostHogSettingsRoutes } from "./routes/app-settings.js"
import { RuntimeSettings } from "./runtime/runtime-settings.js"
import { GatewayAppOptions } from "./gateway/app-options.js"
import { A2AGatewayOptions } from "./gateway/a2a-gateway.js"
import { registerCredentialRoutes } from "./routes/credentials.js"
import { ProfileStore } from "./profiles.js"
import { registerProfileRoutes } from "./routes/profiles.js"
import { SecretBox, WorkspaceAccessRevoked } from "./workspace/messages.js"
import { registerComputerRoutes } from "./routes/computer.js"
import { registerTalkRoutes } from "./routes/talk.js"
import { registerUploads } from "./routes/uploads.js"
import { registerPublications } from "./routes/publications.js"
import { createPreviewServer, registerPreviewLink } from "./routes/preview.js"
import { registerSessionRoutes } from "./routes/sessions.js"
import { registerNotificationRoutes } from "./routes/notifications.js"
import { PostHogFeedback } from "./posthog-feedback.js"
import { registerAuthenticatedRateLimits } from "./rate-limits.js"
import { registerCatalogRoutes } from "./routes/catalog.js"
import { registerSandboxRoutes } from "./routes/sandboxes.js"
import { registerPluginRoutes } from "./routes/plugins.js"
import { createPluginOriginServer } from "./routes/plugin-origin.js"
import { PluginGrants } from "./runtime/plugin-grants.js"
import { registerDelegation } from "./routes/delegation.js"
import { registerOrchestration } from "./routes/orchestration.js"
import { createMcpOAuth, registerManagementMcp, mcpCallbacks } from "./routes/management-mcp.js"
import { registerSessionLookup } from "./routes/session-lookup.js"
import { registerBotRoutes } from "./routes/bots.js"
import { registerIncognitoGuard } from "./runtime/incognito.js"
import { registerOutcomeRoutes } from "./routes/outcomes.js"
import { OutcomeService } from "./runtime/outcomes.js"
import { registerAutomationRoutes, type AutomationScheduler } from "./routes/automations.js"
import { registerA2ARoutes } from "./routes/a2a.js"
import { automationsPlugin } from "./plugins/automations.js"
import { createPluginHost, type PluginHost } from "./plugins/host.js"
import { registerPlatformToolCatalogRoutes } from "./runtime/platform-tools.js"
import { gatewayGroupSource, useGroupSource } from "./runtime/sharing-groups.js"
import { registerIntegrationRoutes } from "./routes/integrations.js"
import { registerSlackRoutes } from "./routes/slack.js"
import { SlackTools } from "./slack/access.js"
import { registerSlackFiles } from "./slack/files.js"
import { registerSlackTools } from "./slack/tools.js"
import { AgentChatRegistry } from "./agentchat/registry.js"
import { isChatSurfaceId } from "./agentchat/types.js"
import { registerAgentChatRoutes } from "./routes/agentchat.js"
import { TeamsChat } from "./teams/index.js"
import { registerTeamsRoutes } from "./routes/teams.js"
import { SlackWorkspace } from "./slack/workspace.js"
import { GitHubAccess } from "./github.js"
import { dispatchIssue } from "./github-issues.js"
import { registerGitHubHook, registerGitHubRoutes } from "./routes/github.js"
import { dispatchGitHubAutomations } from "./github-automations.js"
import { providerFactories } from "./git-providers/index.js"
import type { GitProviderId } from "./git-providers/types.js"
import { registerGitProviderHook, registerGitProviderRoutes } from "./routes/git-providers.js"
import { createWorkloadIdentity } from "./auth/workload-identity.js"
import { registerWorkloadIdentityRoutes } from "./routes/workload-identity.js"
import { registerStaticWeb } from "./static-web.js"
import { PostgresWebAssets } from "./db/web-assets.js"
import {
  applicationOrigin, createAuthenticator, registerProxyApiAuthentication, registerProxyOriginProtection, usesDirectory, validateDeploymentAuth,
} from "./auth/auth.js"

export interface ServerDeps {
  config?: AppConfig
  store?: Store
  /** The local launcher's private data folder; hosted deployments use DATABASE_URL. */
  localDataDir?: string
  /** Original provider environment, delegated only to explicitly selected local existing agents. */
  localHarnessEnv?: Record<string, string>
  sandboxes?: SandboxProvider
  /** Tests allow local repositories. Deployments use MOYAI_PLUGIN_SOURCES. */
  allowPluginSource?: (repoUrl: string) => boolean
  storage?: CheckpointStorage
  github?: GitHubAccess
}

export interface MoyaiServer {
  app: FastifyInstance
  previews?: FastifyInstance
  /** Serves plugin pages on the plugin domain. Absent unless MOYAI_PLUGIN_DOMAIN is set. */
  pluginOrigin?: FastifyInstance
  config: AppConfig
  store: Store
  sandboxes: SandboxProvider
  /** The plugins an admin installed from Git. It loads each one and hands it to `plugins`, where it runs. */
  pluginRegistry: PluginRegistry
  orchestrator: SessionOrchestrator
  scheduler: AutomationScheduler
  plugins: PluginHost
  close(): Promise<void>
}

export async function createServer(deps: ServerDeps = {}): Promise<MoyaiServer> {
  const config = deps.config ?? loadConfig()
  validateDeploymentAuth(config)
  const checkpointBackend = deps.storage ? undefined : assertCheckpointStorage(config)
  initTelemetry(config)

  if (config.authMode === "accounts" && !deps.store && !config.databaseUrl) {
    throw new Error("MOYAI_AUTH_MODE=accounts requires DATABASE_URL so accounts and settings survive restarts.")
  }
  const mainPool = !deps.store && config.databaseUrl ? new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.databasePoolMax,
  }) : undefined
  const localStore = !deps.store && !mainPool && deps.localDataDir
    ? await LocalStore.open(resolve(deps.localDataDir, "store.bin")) : undefined
  const store = deps.store ?? (mainPool ? new PostgresStore(mainPool) : localStore ?? new MemoryStore())
  if (store instanceof PostgresStore) store.attachments.bucket = store.media.bucket = createUploadBucket(config)
  const gatewayOptions = new GatewayAppOptions(config, store)
  const postHogFeedback = new PostHogFeedback(config, store)
  const gatewaySettings = config.authMode === "accounts" ? new GatewaySettings(config, store, gatewayOptions) : undefined
  const sso = gatewaySettings ? new SsoConfiguration(config, store, gatewaySettings) : undefined
  const accounts = usesDirectory(config) ? new Accounts(config, store, sso) : undefined
  let sessionLogin: SessionLogin | undefined
  let gatewayLogin: AccountLogin | undefined
  let slackLogin: AccountLogin | undefined
  if (config.authMode === "litellm") {
    const login = new GatewayLogin(config, store, gatewayOptions)
    sessionLogin = gatewayLogin = slackLogin = new AccountLogin(config, store, {
      startPath: login.startPath, callbackPath: login.callbackPath, current: async () => login,
      gatewayUiRoot: () => login.gatewayUiRoot,
    })
  } else if (sso) {
    const settings = sso
    const login = new AccountLogin(config, store, {
      startPath: "/api/auth/oidc/start", callbackPath: "/auth/oidc/callback", current: () => settings.login(),
    }, gatewaySettings)
    sessionLogin = slackLogin = login
    gatewayLogin = login
  }
  const authenticate = createAuthenticator(config, accounts, sessionLogin)
  await store.init()
  if (localStore) await recoverLocalSessions(store)
  const runtimeSettings = new RuntimeSettings(config, store)
  await runtimeSettings.load().catch(err => {
    console.warn("Failed to load runtime settings at startup; using defaults:", err instanceof Error ? err.message : String(err))
  })
  await gatewayOptions.load().catch(err => {
    console.warn("Failed to load gateway options at startup; using defaults:", err instanceof Error ? err.message : String(err))
  })
  await gatewaySettings?.seed()
  let stopHeartbeat: (() => void) | undefined
  // Only deployments with the admin Settings page get telemetry, so every install that
  // sends it also has the off switch.
  const telemetryAvailable = Boolean(mainPool && !deps.store && accounts)
  if (telemetryAvailable && mainPool) {
    let version = "unknown"
    try {
      version = String(JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8")).version)
    } catch { /* telemetry must never block startup */ }
    readTelemetryEnabled(store).then(enabled => {
      if (enabled) console.log("Anonymous usage telemetry is on: Moyai sends one daily summary of AI gateway, MCP, skills and page usage to LiteLLM. Turn it off in Settings > Security & privacy > Telemetry.")
    }, () => {})
    stopHeartbeat = startHeartbeat(mainPool, { version, log: (message, error) => console.warn(message, error) })
  }
  const seeded = sso && config.ssoSeed ? await sso.seed(config.ssoSeed) : undefined
  if (seeded === "unreachable") {
    console.warn("Single sign-on from MOYAI_SSO_ISSUER was not saved: the issuer's OpenID Connect discovery could not be read.")
  } else if (seeded === "needs-password-admin") {
    console.warn("Single sign-on from MOYAI_SSO_ISSUER was not saved: add an admin who signs in with a password before switching identity providers.")
  }

  const storage = deps.storage ?? createCheckpointStorage(config)
  const countBound = async () => store instanceof PostgresStore
    ? store.countBoundSandboxes()
    : (await store.listSessions()).filter(session => session.sandboxId).length
  const warmSlots = config.openSandboxDomain && store instanceof PostgresStore
    ? store.warmSlots(config.internalUrl)
    : undefined
  const sandboxes = deps.sandboxes ?? createSandboxProvider(config, countBound, warmSlots, runtimeSettings, () => readSandboxPoolsConfig(store))
  const sandboxRegistry = new SandboxRegistry(store)
  await sandboxRegistry.load().catch(() => {})
  const gateway = new LiteLLMGateway(config, gatewayLogin, gatewaySettings, gatewayOptions)
  const github = deps.github ?? new GitHubAccess(config, fetch, Date.now, store)
  const workloadIdentity = createWorkloadIdentity(config, store)
  let tools: SlackTools | undefined
  const chats = new AgentChatRegistry()
  const orchestrator = new SessionOrchestrator(
    config, store, sandboxes, storage, gateway, github,
    async (session, run, actor, source) => {
      // Another chat surface checks its own link; only Slack turns get Slack tools.
      const kind = source && typeof source === "object" && "kind" in source ? source.kind : undefined
      if (isChatSurfaceId(kind) && kind !== "slack") {
        const surface = chats.get(kind)
        if (!surface) throw new WorkspaceAccessRevoked()
        await surface.turnAccess(session, source)
        return undefined
      }
      return tools?.forTurn(session, run, actor, source)
    },
    workloadIdentity,
    sandboxRegistry,
    runtimeSettings,
    config.localWorkspace ? deps.localHarnessEnv : undefined,
  )
  const slack = config.databaseUrl
    ? new SlackWorkspace(
      store, config, orchestrator, slackLogin?.senderLogin,
      undefined, undefined, undefined, undefined, undefined, undefined,
      accounts && (id => accounts.isActive(id)),
      async (userId, revision, options) => {
        const fallbackDefaultModel = !gateway.login ? (await readSessionDefaults(store)).modelId ?? undefined : undefined
        return gateway.listModels(userId, revision, "sender", { ...options, fallbackDefaultModel })
      },
      undefined,
      (modelId, userId, revision) => gateway.supportedEfforts(modelId, userId, revision),
      postHogFeedback,
    )
    : undefined
  if (slack) {
    tools = new SlackTools(store, config.sessionSecret, slack)
    orchestrator.notifyCredentialHandoff = (...args) => slack.notifyCredentialHandoff(...args)
    // Cosmetic and best effort: never hold the GitHub webhook response on Slack.
    orchestrator.onPullRequestMerged = async pr => {
      void slack.reactToMerge(pr.sessionId).catch(() => console.warn("Could not react to a merged PR in Slack."))
    }
  }
  const connectorFlow = gatewayLogin
    ? new ConnectorOAuth(store, gateway, gatewayLogin, stripTrailingSlashes(config.publicUrl))
    : undefined
  if (connectorFlow) {
    connectorFlow.onConnected(async ({ server, pending }) => {
      for (const card of pending) {
        if (slack) {
          await slack.updateMessage(card.installation, card.channel, card.ts,
            `✅ Connected to ${server.name}. Picking up its tools when the session resumes.`,
          ).catch(() => console.warn("Could not update a Slack connector card."))
        }
      }
    })
  }
  const automations = automationsPlugin(config, store, orchestrator)
  const scheduler = automations.scheduler
  const checkpointPool = checkpointBackend === "postgres" ? createCheckpointPool(config.databaseUrl!) : undefined
  const checkpoints = checkpointPool
    ? new PostgresCheckpointStore(checkpointPool, { maxBytes: () => runtimeSettings.snapshot().checkpointMaxBytes })
    : undefined
  let abandonedTimer: ReturnType<typeof setInterval> | undefined
  // Recovery can dispatch turns, and a turn must not run before installed plugins have registered their hooks. So it
  // starts once they have loaded, further down, like the session worker.
  let startRecovery: (() => Promise<void>) | undefined
  if (!config.temporalEnabled && store instanceof PostgresStore) {
    startRecovery = async () => {
      await orchestrator.recoverAbandonedRuns()
      abandonedTimer = setInterval(() => void orchestrator.recoverAbandonedRuns().catch(() => {}), 60_000)
      abandonedTimer.unref()
    }
  }
  sandboxes.warmup?.(orchestrator.getBlueprint())
  const isReady = async () => await sandboxes.controllerReady?.().catch(() => false) ?? true
  const workerStartup = new AbortController()
  let stopWorker: (() => Promise<void>) | undefined
  // The worker runs turns too, so it also starts once plugins have loaded.
  let pluginsLoaded = (): void => {}
  const afterPlugins = new Promise<void>(resolve => { pluginsLoaded = resolve })
  let startWorker: (() => Promise<void>) | undefined
  const deferWorkerStart = config.temporalEnabled && store instanceof PostgresStore && Boolean(config.openSandboxReadyReserve)
  if (config.temporalEnabled && store instanceof PostgresStore) {
    const { startSessionWorker } = await import("./runtime/temporal.js")
    const start = () => startSessionWorker(config, store, orchestrator, scheduler, sandboxes, workerStartup.signal)
    if (deferWorkerStart) {
      void (async () => {
        await afterPlugins
        if (!await waitForSandboxController(sandboxes, workerStartup.signal, 200)) return
        const stop = await start()
        if (workerStartup.signal.aborted) await stop?.()
        else stopWorker = stop
      })().catch(error => {
        if (workerStartup.signal.aborted) {
          console.error("Temporal session worker failed to clean up after shutdown", error)
          return
        }
        console.error("Temporal session worker failed to start", error)
        process.exitCode = 1
        process.kill(process.pid, "SIGTERM")
      })
    } else {
      startWorker = async () => { stopWorker = await start() }
    }
  }

  const app = Fastify({
    logger: false, return503OnClosing: false,
    rewriteUrl: gatewayLogin ? request => rewriteArtifactUploadUrl(request.url ?? "/") : undefined,
  })
  app.get("/readyz", async (_request, reply) => {
    const ready = await isReady() && (!deferWorkerStart || Boolean(stopWorker))
    return reply.code(ready ? 200 : 503).send({ ready })
  })
  if (config.otelEndpoint) {
    const stopMain = mainPool && observePostgresPool(mainPool, "main")
    const stopCheckpoint = checkpointPool && observePostgresPool(checkpointPool, "checkpoint")
    app.addHook("onClose", async () => {
      stopMain?.()
      stopCheckpoint?.()
    })
  }
  let drainingHttp = false
  app.addHook("onSend", async (request, reply, payload) => {
    if (drainingHttp) reply.header("connection", "close")
    const path = request.url.split("?", 1)[0]
    if ((path === "/api" || path.startsWith("/api/")) && reply.getHeader("cache-control") === undefined) {
      reply.header("cache-control", "no-store")
    }
    return payload
  })
  if (checkpoints) {
    app.addHook("onReady", async () => checkpoints.startCleanup())
    app.addHook("onClose", async () => checkpoints.close())
  }
  registerHttpTelemetry(app, {
    resolveFallbackTraceparent: gatewayLogin
      ? (request) => extractGatewayRelayTraceparent(request, gatewayLogin)
      : undefined,
  })
  await app.register(fastifyRateLimit, { global: false, max: 600, timeWindow: "1 minute" })
  await app.register(fastifyCookie)
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } })
  const upgradeSockets = new Set<Duplex>()
  const trackUpgrade = (_request: IncomingMessage, socket: Duplex) => {
    upgradeSockets.add(socket)
    socket.once("close", () => upgradeSockets.delete(socket))
  }
  app.server.prependListener("upgrade", trackUpgrade)
  app.addHook("preClose", async () => {
    app.server.removeListener("upgrade", trackUpgrade)
  })
  await app.register(fastifyCors, { origin: config.authMode === "proxy" || sessionLogin ? applicationOrigin(config) : true, credentials: true })
  registerProxyOriginProtection(app, config)
  const limitAnonymous = app.rateLimit()
  registerProxyApiAuthentication(app, config, authenticate, sessionLogin, limitAnonymous)
  registerAuthenticatedRateLimits(app, config, store, limitAnonymous)

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "Validation error", issues: err.issues })
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500
    const message = err instanceof Error ? err.message : String(err)
    return reply.status(status).send({ error: message })
  })

  const profiles = new ProfileStore(store, new SecretBox(config.sessionSecret))
  registerAuthRoutes(app, config, { login: sessionLogin, accounts, sso, skillsEnabled: Boolean(gatewayLogin), gatewaySettings, store, profiles })
  registerSessionDefaultsRoutes(app, config, store)
  if (accounts) registerSettingsRoutes(app, config, accounts, store, sso, gatewaySettings, gatewayLogin, telemetryAvailable)
  registerPageUsageRoutes(app, config, store, telemetryAvailable ? mainPool : undefined)
  registerRuntimeSettingsRoutes(app, config, runtimeSettings)
  const botSettings = gatewaySettings ?? new GatewaySettings(config, store)
  const a2aGateway = new A2AGatewayOptions(config, store, botSettings)
  const syncAgents = () => {
    if (gatewayLogin) void syncBotAgents(config, store, botSettings, a2aGateway)
      .catch(() => app.log.warn("Bot A2A registration failed. Will retry."))
  }
  registerAppSettingsRoutes(app, config, gatewayOptions, a2aGateway, syncAgents)
  registerPostHogSettingsRoutes(app, config, postHogFeedback)
  if (gatewayLogin) registerGatewayRelay(app, gatewayLogin, store, gateway)
  registerSessionRoutes(app, config, store, orchestrator, gateway.skills, authenticate, chats, slack, postHogFeedback)
  registerNotificationRoutes(app, config, store, orchestrator)
  registerCredentialRoutes(app, config, orchestrator.credentials)
  registerUploads(app, config, store)
  registerPublications(app, config, store, orchestrator)
  registerPreviewLink(app, config, store)
  const previews = await createPreviewServer(config, store, orchestrator)
  const analytics = new UsageAnalyticsService(store, new GatewaySpendClient(config, gatewaySettings, gatewayLogin, gatewayOptions), undefined,
    // Only sessions the viewer has joined are checked, as in the sidebar: asking Slack about every session in the
    // workspace cannot finish within a page load.
    slack ? async (viewer, sessions) => {
      const shown = new Set(sessions.map(session => session.id))
      const joined = (await store.participatedSessions(viewer.id, PARTICIPATED_LIMIT)).filter(session => shown.has(session.id))
      return new Set((await slack.participating(viewer, joined)).sessions.map(session => session.id))
    } : undefined,
    userId => gateway.listMcpServers(userId))
  registerAnalyticsRoutes(app, config, analytics)
  registerComputerRoutes(app, config, store, orchestrator, authenticate)
  registerTalkRoutes(app, config, store, gateway, orchestrator)
  registerCatalogRoutes(app, orchestrator, sandboxes, gateway, config, store)
  registerSandboxRoutes(app, config, sandboxRegistry, sandboxes, store)
  registerProfileRoutes(app, config, profiles, () => orchestrator.listHarnesses())
  if (gatewayLogin && (gatewaySettings || config.authMode === "litellm" && config.litellmApiKey)) {
    gateway.botKnowledge = new BotKnowledge(store, botSettings, gatewayLogin)
  }
  const syncBots = () => {
    syncAgents()
    // The app logger is off, so app.log would drop this.
    void gateway.botKnowledge?.sync().catch(() => console.warn("Bot knowledge registration failed. Will retry."))
  }
  if (gateway.botKnowledge) {
    let timer: NodeJS.Timeout
    app.addHook("onReady", async () => {
      syncBots()
      timer = setInterval(syncBots, 5 * 60_000).unref()
    })
    app.addHook("onClose", async () => clearInterval(timer))
  }
  const groupSource = gatewayGroupSource(config, store, gateway)
  if (groupSource) useGroupSource(store, groupSource)
  registerIncognitoGuard(app, store)
  registerBotRoutes(app, config, store, orchestrator, gateway.skills, syncBots)
  const automationService = automations.service
  registerDelegation(app, config, store, orchestrator, github)
  const outcomeService = new OutcomeService(store, automationService)
  registerOrchestration(app, config, store, orchestrator, automationService, outcomeService,
    slack && (async (session, source) => Boolean(await slack.managed.authorize(session, source).catch(() => undefined))),
    a2aGateway)
  registerOutcomeRoutes(app, config, store, outcomeService)
  registerSessionLookup(app, config, store)
  registerManagementMcp(app, config, store, createMcpOAuth(config, store, async () => {
    const gateway = (await botSettings.botConnection())?.url ?? config.litellmApiBase
    return [...await mcpCallbacks(store), `${stripTrailingSlashes(gateway).replace(/\/v1$/, "")}/callback`]
  }, gatewayLogin))
  registerAutomationRoutes(app, config, store, scheduler, automationService)
  registerPlatformToolCatalogRoutes(app, config, orchestrator.git)
  registerA2ARoutes(app, config, store, orchestrator, authenticate)
  registerIntegrationRoutes(app, config, store, gateway, connectorFlow, a2aGateway)
  // Features register through the plugin host. Automations ship with the server and load by default.
  // Plugins register turn hooks on this runner. The turn loop is only told about it while a plugin has a hook, so
  // a server whose plugins register none behaves exactly as one with no hooks.
  const turnHooks: TurnHooks = new HookRunner()
  const plugins = createPluginHost(app, {
    hooks: turnHooks,
    onHooksChanged: count => { orchestrator.turnHooks = count > 0 ? turnHooks : undefined },
  })
  plugins.load(automations)
  registerSlackRoutes(app, config, slack, store)
  if (slack) {
    if (tools) {
      registerSlackTools(app, tools, connectorFlow)
      registerSlackFiles(app, tools)
    }
  }
  // Every chat surface starts and stops through the AgentChat registry.
  // Webhook surfaces also get the shared /hooks/<id>/messages and linking routes.
  if (slack) chats.register(slack)
  // Microsoft Teams needs encrypted storage. An admin connects the bot in Settings; TEAMS_* values are the fallback.
  const teams = config.databaseUrl
    ? new TeamsChat(config.teams, store, config, orchestrator, {
      login: slackLogin?.senderLogin,
      isActive: accounts && (id => accounts.isActive(id)),
      listModels: (userId, revision, options) => gateway.listModels(userId, revision, "sender", options),
    })
    : undefined
  if (teams) chats.register(teams)
  registerTeamsRoutes(app, config, teams)
  registerAgentChatRoutes(app, config, chats)
  app.addHook("onReady", async () => chats.start())
  app.addHook("onClose", async () => chats.close())
  registerGitHubRoutes(app, config, github)
  registerGitHubHook(app, config, store, orchestrator.pullRequestEvents, github.connections,
    (body, deliveryId) => dispatchIssue(config, store, github, orchestrator, body, deliveryId),
    (event, body) => dispatchGitHubAutomations({
      store,
      trigger: (auto, context) => scheduler.trigger(auto, context, undefined, false, true),
      repositories: async ownerId => (await github.repositoryCatalog(ownerId)).repositories
        .filter(repository => !repository.archived).map(repository => repository.fullName),
      appLogin: async () => { const slug = await github.appSlug(); return slug ? `${slug}[bot]` : null },
      log: (error, automationId) => app.log.error({ err: error, automationId }, "GitHub event automation trigger failed"),
    }, event, body))
  for (const id of Object.keys(providerFactories) as GitProviderId[]) {
    const provider = orchestrator.git.registry.get(id)
    registerGitProviderRoutes(app, config, id, provider)
    if (provider) registerGitProviderHook(app, store, orchestrator.pullRequestEvents, provider)
  }
  registerWorkloadIdentityRoutes(app, config, workloadIdentity)
  app.addHook("onReady", async () => {
    orchestrator.wakes.start()
    orchestrator.goals.start()
  })

  // Internal checkpoint blob relay for remote sandbox Pods. Direct S3 needs no relay.
  const secret = checkpointSecret(config)
  if (checkpoints) registerPostgresCheckpointRelay(app, checkpoints, secret!)
  if (checkpointBackend === "local") {
    const checkpointRoot = resolve(config.localCheckpointDir)
    const safeCheckpointPath = (rawKey: string): string => {
      // Fastify has already decoded the route parameter once.
      const full = resolve(checkpointRoot, rawKey)
      if (!full.startsWith(checkpointRoot + sep)) {
        throw Object.assign(new Error("Invalid checkpoint key"), { statusCode: 400 })
      }
      return full
    }
    app.addContentTypeParser(
      ["application/gzip", "application/octet-stream"],
      { parseAs: "buffer" },
      (_req, body, done) => done(null, body),
    )
    app.put<{ Params: { key: string } }>("/api/internal/checkpoints/:key", { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
      if (secret && !verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) {
        return reply.status(401).send({ error: "A valid, unexpired checkpoint transfer signature is required." })
      }
      const full = safeCheckpointPath(req.params.key)
      await mkdir(dirname(full), { recursive: true })
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""))
      await writeFile(full, buf)
      return reply.status(200).send({ ok: true, bytes: buf.length })
    })
    app.get<{ Params: { key: string } }>("/api/internal/checkpoints/:key", async (req, reply) => {
      if (secret && !verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) {
        return reply.status(401).send({ error: "A valid, unexpired checkpoint transfer signature is required." })
      }
      const full = safeCheckpointPath(req.params.key)
      try {
        const buf = await readFile(full)
        return reply.type("application/gzip").send(buf)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reply.status(404).send({ error: "Checkpoint not found" })
        }
        req.log.error({ err: error }, "Could not read checkpoint")
        return reply.status(500).send({ error: "Could not read checkpoint" })
      }
    })
  }

  // Serve built React UI if present
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const staticDir = config.staticDir ?? resolve(__dirname, "../../web/dist")
  if (existsSync(staticDir)) {
    await registerStaticWeb(app, staticDir, config.previewDomain, mainPool && new PostgresWebAssets(mainPool), config.pluginDomain)
  }

  // The registry records the plugins an admin installed from Git. It fetches and checks each one, then hands it to the
  // plugin host above: the plugin's setup gets a host scope as its API, so the host is the one place plugins register
  // and run. There are none unless the operator set MOYAI_PLUGIN_SOURCES. They load last, after every route of the
  // server's own, so a plugin that wants a path the server has is the one refused. A broken plugin is skipped and
  // reported, never fatal.
  const pluginRegistry = new PluginRegistry(store, {
    allowSource: deps.allowPluginSource ?? (repoUrl => pluginSourceAllowed(config.pluginSources, repoUrl)),
    apiFor: plugin => plugins.scope(plugin.id),
  })
  const pluginGrants = new PluginGrants(store)
  registerPluginRoutes(app, config, pluginRegistry, () => pluginRegistry.loaded(), id => plugins.removeHooks(id), pluginGrants)
  await pluginRegistry.loadAll()
  // Plugin panels get a server of their own, on their own domain. Without MOYAI_PLUGIN_DOMAIN there is none.
  const pluginOrigin = await createPluginOriginServer(config, pluginRegistry, pluginGrants)
  pluginsLoaded()
  await startRecovery?.()
  await startWorker?.()

  let closing: Promise<void> | undefined
  async function close() {
    drainingHttp = true
    workerStartup.abort()
    clearInterval(abandonedTimer)
    stopHeartbeat?.()
    orchestrator.stopIdleReaper()
    plugins.stop()
    await orchestrator.wakes.stop()
    await orchestrator.goals.stop()
    const timeout = setTimeout(() => {
      app.server.closeAllConnections()
      for (const socket of upgradeSockets) socket.destroy()
    }, config.httpDrainSeconds * 1000)
    timeout.unref()
    try {
      await Promise.all([app.close(), previews?.close(), pluginOrigin?.close()])
    } finally {
      clearTimeout(timeout)
    }
    await stopWorker?.()
    await sandboxes.close()
    await pluginRegistry.close()
    await store.close()
    await shutdownTelemetry()
  }

  return {
    app,
    previews,
    pluginOrigin,
    config,
    store,
    sandboxes,
    pluginRegistry,
    orchestrator,
    scheduler,
    plugins,
    close() {
      return closing ??= close()
    },
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  createServer().then(async (server) => {
    server.orchestrator.startIdleReaper()
    await server.plugins.start()
    await server.previews?.listen({ port: 8789, host: server.config.host })
    await server.pluginOrigin?.listen({ port: 8790, host: server.config.host })
    await server.app.listen({ port: server.config.port, host: server.config.host })
    console.log(
      `[moyai-server] v2 listening on http://${server.config.host}:${server.config.port} (profile=${server.config.runtimeProfile})`,
    )
    const stop = async () => {
      try {
        await server.close()
        process.exit(process.exitCode ?? 0)
      } catch (error) {
        console.error("Moyai shutdown failed", error)
        process.exit(1)
      }
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
}
