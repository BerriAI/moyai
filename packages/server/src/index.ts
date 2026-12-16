import { randomUUID } from "node:crypto"
import { createReadStream, createWriteStream, existsSync } from "node:fs"
import { mkdir, rename, rm, stat } from "node:fs/promises"
import { resolve, dirname, sep } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyCookie from "@fastify/cookie"
import fastifyCors from "@fastify/cors"
import fastifyRateLimit from "@fastify/rate-limit"
import fastifyStatic from "@fastify/static"
import { ZodError } from "zod"
import { loadConfig, type AppConfig } from "./config.js"
import { initTelemetry, registerHttpTelemetry, shutdownTelemetry } from "./telemetry.js"
import { MemoryStore, PostgresStore, type Store } from "./db/store.js"
import { createCheckpointStorage, type CheckpointStorage } from "./runtime/storage.js"
import { checkpointSecret, verifyCheckpointSignature } from "./runtime/checkpoint-auth.js"
import { createSandboxProvider, type SandboxProvider } from "./runtime/opensandbox.js"
import { SessionOrchestrator } from "./runtime/lifecycle.js"
import { GatewayLogin, type DelegatedGatewayLogin, type SessionLogin } from "./gateway/login.js"
import { OidcLogin } from "./auth/oidc.js"
import { extractGatewayRelayTraceparent, registerGatewayRelay } from "./routes/gateway-relay.js"
import { LiteLLMGateway } from "./gateway/litellm.js"
import { registerAuthRoutes } from "./routes/auth.js"
import { registerSessionRoutes } from "./routes/sessions.js"
import { registerCatalogRoutes } from "./routes/catalog.js"
import { registerHarnessAndSetupRoutes } from "./routes/harnesses.js"
import { registerSessionControlRoutes } from "./routes/session-control.js"
import { registerDelegation } from "./routes/delegation.js"
import { registerBotRoutes } from "./routes/bots.js"
import { AutomationScheduler, registerAutomationRoutes } from "./routes/automations.js"
import { registerIntegrationRoutes } from "./routes/integrations.js"
import { registerSlackRoutes } from "./routes/slack.js"
import { SlackWorkspace } from "./slack/workspace.js"
import { GitHubAccess } from "./github.js"
import { registerGitHubRoutes } from "./routes/github.js"
import { applicationOrigin, registerProxyApiAuthentication, registerProxyOriginProtection, validateDeploymentAuth } from "./auth/auth.js"

export interface ServerDeps {
  config?: AppConfig
  store?: Store
  sandboxes?: SandboxProvider
  storage?: CheckpointStorage
  github?: GitHubAccess
}

export interface MoyaiServer {
  app: FastifyInstance
  config: AppConfig
  store: Store
  sandboxes: SandboxProvider
  orchestrator: SessionOrchestrator
  scheduler: AutomationScheduler
  close(): Promise<void>
}

export async function createServer(deps: ServerDeps = {}): Promise<MoyaiServer> {
  const config = deps.config ?? loadConfig()
  validateDeploymentAuth(config)
  initTelemetry(config)

  const store =
    deps.store ?? (config.databaseUrl ? new PostgresStore(config.databaseUrl) : new MemoryStore())
  let sessionLogin: SessionLogin | undefined
  let gatewayLogin: DelegatedGatewayLogin | undefined
  if (config.authMode === "litellm") {
    const litellmLogin = new GatewayLogin(config, store)
    sessionLogin = litellmLogin
    gatewayLogin = litellmLogin
  } else if (config.authMode === "oidc") {
    const oidcLogin = new OidcLogin(config, store)
    sessionLogin = oidcLogin
    if (oidcLogin.hasGatewayExchange) gatewayLogin = oidcLogin
  }
  await store.init()

  const storage = deps.storage ?? createCheckpointStorage(config)
  const countBound = async () => store instanceof PostgresStore
    ? store.countBoundSandboxes()
    : (await store.listSessions()).filter(session => session.sandboxId).length
  const sandboxes = deps.sandboxes ?? createSandboxProvider(config, countBound)
  const gateway = new LiteLLMGateway(config, gatewayLogin)
  const github = deps.github ?? new GitHubAccess(config, fetch, Date.now, store)
  const orchestrator = new SessionOrchestrator(config, store, sandboxes, storage, gateway, github)
  const scheduler = new AutomationScheduler(store, orchestrator, config.temporalEnabled)
  if (!config.temporalEnabled && store instanceof PostgresStore) {
    await store.recoverAbandonedRuns()
  }
  const stopWorker = config.temporalEnabled && store instanceof PostgresStore
    ? await (await import("./runtime/temporal.js")).startSessionWorker(config, store, orchestrator, scheduler)
    : undefined

  const app = Fastify({ logger: false })
  registerHttpTelemetry(app, {
    resolveFallbackTraceparent: gatewayLogin
      ? (request) => extractGatewayRelayTraceparent(request, gatewayLogin)
      : undefined,
  })
  await app.register(fastifyRateLimit, { max: 600, timeWindow: "1 minute" })
  await app.register(fastifyCookie)
  await app.register(fastifyCors, { origin: config.authMode === "proxy" || sessionLogin ? applicationOrigin(config) : true, credentials: true })
  registerProxyOriginProtection(app, config)
  registerProxyApiAuthentication(app, config, sessionLogin)

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "Validation error", issues: err.issues })
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500
    const message = err instanceof Error ? err.message : String(err)
    return reply.status(status).send({ error: message })
  })

  registerAuthRoutes(app, config, sessionLogin)
  if (gatewayLogin) registerGatewayRelay(app, gatewayLogin, store, gateway)
  registerSessionRoutes(app, config, store, orchestrator)
  registerCatalogRoutes(app, orchestrator, sandboxes, gateway, config)
  registerHarnessAndSetupRoutes(app, config, store)
  registerSessionControlRoutes(app, config, store, orchestrator, gateway, sandboxes)
  registerBotRoutes(app, config, store, orchestrator)
  registerDelegation(app, config, store, orchestrator)
  registerAutomationRoutes(app, config, store, scheduler)
  registerIntegrationRoutes(app, config, store, scheduler, gateway)
  const slack = config.databaseUrl
    ? new SlackWorkspace(store, config, orchestrator, gatewayLogin instanceof GatewayLogin ? gatewayLogin : undefined)
    : undefined
  registerSlackRoutes(app, config, slack, store)
  if (slack) {
    app.addHook("onReady", async () => slack.start())
    app.addHook("onClose", async () => slack.close())
  }
  registerGitHubRoutes(app, config, github)

  // Internal checkpoint blob relay for remote sandbox Pods when S3 is not configured
  const secret = checkpointSecret(config)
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
    (_req, payload, done) => done(null, payload),
  )
  app.put<{ Params: { key: string } }>("/api/internal/checkpoints/:key", async (req, reply) => {
    if (secret && !verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) {
      return reply.status(401).send({ error: "A valid, unexpired checkpoint transfer signature is required." })
    }
    const full = safeCheckpointPath(req.params.key)
    await mkdir(dirname(full), { recursive: true })
    const tmp = `${full}.${randomUUID()}.tmp`
    try {
      const source = req.body instanceof Readable
        ? req.body
        : Readable.from([Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""))])
      await pipeline(source, createWriteStream(tmp))
      await rename(tmp, full)
      const info = await stat(full)
      return reply.status(200).send({ ok: true, bytes: info.size })
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
  })
  app.get<{ Params: { key: string } }>("/api/internal/checkpoints/:key", async (req, reply) => {
    if (secret && !verifyCheckpointSignature(req.params.key, req.method, req.query, secret)) {
      return reply.status(401).send({ error: "A valid, unexpired checkpoint transfer signature is required." })
    }
    const full = safeCheckpointPath(req.params.key)
    if (!existsSync(full)) return reply.status(404).send({ error: "Checkpoint not found" })
    return reply.type("application/gzip").send(createReadStream(full))
  })

  // Serve built React UI if present
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const staticDir = config.staticDir ?? resolve(__dirname, "../../web/dist")
  if (existsSync(staticDir)) {
    await app.register(fastifyStatic, { root: staticDir, prefix: "/" })
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/") || req.url.startsWith("/hooks/")) {
        return reply.status(404).send({ error: "Not found" })
      }
      return reply.sendFile("index.html")
    })
  }

  return {
    app,
    config,
    store,
    sandboxes,
    orchestrator,
    scheduler,
    async close() {
      orchestrator.stopIdleReaper()
      scheduler.stopAll()
      await app.close()
      await stopWorker?.()
      await sandboxes.close()
      await store.close()
      await shutdownTelemetry()
    },
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  createServer().then(async (server) => {
    server.orchestrator.startIdleReaper()
    await server.scheduler.syncAll()
    await server.app.listen({ port: server.config.port, host: server.config.host })
    console.log(
      `[moyai-server] v2 listening on http://${server.config.host}:${server.config.port} (profile=${server.config.runtimeProfile})`,
    )
    const stop = async () => {
      await server.close()
      process.exit(0)
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
}
