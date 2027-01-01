import pg from "pg"
import { z } from "zod"
import { DEFAULT_BLUEPRINTS, PrepareCommands, RuntimeProfileSchema, ephemeralStorageRequestExceedsLimit, memoryQuantityPattern, memoryRequestExceedsLimit } from "@moyai/shared"
import { gatewayRoot, signInEndpoint } from "@moyai/core"
import { parsePluginSources } from "./runtime/plugin-sources.js"

const cpuQuantityPattern = /^(\d+)(?:\.(\d{1,3})|(m))?$/
const CpuQuantity = z.union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(cpuQuantityPattern, "Use CPU cores or millicores, e.g. 4 or 500m"))
  .refine(value => parseFloat(value) > 0, "CPU must be positive")

function cpuMillicores(quantity: string): bigint | undefined {
  const match = cpuQuantityPattern.exec(quantity)
  if (!match) return undefined
  const [, whole, fraction = "", millicores] = match
  return millicores ? BigInt(whole) : BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0"))
}

export const MemoryLimit = z.string()
  .regex(memoryQuantityPattern, "Include a memory unit, e.g. 512Mi or 32Gi")
  .refine(value => parseFloat(value) > 0, "Memory must be positive")

export const EphemeralStorageQuantity = z.string()
  .regex(memoryQuantityPattern, "Include a storage unit, e.g. 512Mi or 20Gi")
  .refine(value => parseFloat(value) > 0, "Ephemeral storage must be positive")

export { ephemeralStorageRequestExceedsLimit, memoryRequestExceedsLimit }

const BlueprintResourcesSchema = z.record(
  z.string().refine(id => DEFAULT_BLUEPRINTS.some(b => b.id === id), "Unknown blueprint ID"),
  z.object({
    cpu: CpuQuantity.optional(),
    cpuRequest: CpuQuantity.optional(),
    memory: MemoryLimit.optional(),
    memoryRequest: MemoryLimit.optional(),
    ephemeralStorageRequest: EphemeralStorageQuantity.optional(),
    ephemeralStorageLimit: EphemeralStorageQuantity.optional(),
  }).strict(),
).superRefine((overrides, ctx) => {
  for (const blueprint of DEFAULT_BLUEPRINTS) {
    const override = overrides[blueprint.id]
    if (override?.cpuRequest === undefined) continue
    const request = cpuMillicores(override.cpuRequest)
    const limit = cpuMillicores(override.cpu ?? blueprint.cpuLimit)
    if (request !== undefined && limit !== undefined && request > limit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [blueprint.id, "cpuRequest"],
        message: "CPU request must not exceed the CPU limit",
      })
    }
  }
})
const BlueprintPrepareCommandsSchema = z.record(
  z.string().refine(id => DEFAULT_BLUEPRINTS.some(b => b.id === id), "Unknown blueprint ID"),
  PrepareCommands,
)
const BlueprintIdleTimeoutsSchema = z.record(
  z.string().refine(id => DEFAULT_BLUEPRINTS.some(b => b.id === id), "Unknown blueprint ID"),
  z.number().int().nonnegative(),
)

// QA test services forwarded to sandbox turns of explicitly configured QA bots
// on explicitly opted-in blueprints. They are kept out of the blueprint catalog
// and the sandbox creation spec.
const SandboxTestServicesSchema = z.object({
  blueprints: z.array(
    z.string().refine(id => DEFAULT_BLUEPRINTS.some(b => b.id === id), "Unknown blueprint ID"),
  ).min(1),
  bots: z.array(z.string().trim().min(1)).min(1),
  databaseUrl: z.string().trim().min(1).optional(),
  temporalAddress: z.string().trim().min(1).optional(),
})

function parseIdList(raw: string | undefined) {
  return raw?.split(",").map(id => id.trim()).filter(Boolean) ?? []
}

function postgresTarget(connectionString: string): string | undefined {
  try {
    const { host, port, database } = new pg.Client({ connectionString })
    return JSON.stringify([host.startsWith("/") ? host : host.toLowerCase(), port, database])
  } catch {
    return undefined
  }
}

function sandboxTestServices(env: NodeJS.ProcessEnv) {
  const databaseUrl = env.MOYAI_SANDBOX_TEST_DATABASE_URL?.trim() || undefined
  const temporalAddress = env.MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS?.trim() || undefined
  if (!databaseUrl && !temporalAddress) return undefined
  const blueprints = parseIdList(env.MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS)
  const bots = parseIdList(env.MOYAI_SANDBOX_TEST_SERVICES_BOTS)
  if (!blueprints.length || !bots.length) {
    throw new Error("Sandbox test services require MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS and MOYAI_SANDBOX_TEST_SERVICES_BOTS to opt in blueprint and QA bot IDs.")
  }
  const controlPlaneUrl = env.DATABASE_URL?.trim()
  if (databaseUrl && controlPlaneUrl) {
    const testTarget = postgresTarget(databaseUrl)
    if (databaseUrl === controlPlaneUrl || (testTarget !== undefined && testTarget === postgresTarget(controlPlaneUrl))) {
      throw new Error("MOYAI_SANDBOX_TEST_DATABASE_URL must point at a dedicated test database, never the control-plane DATABASE_URL.")
    }
  }
  return { blueprints, bots, databaseUrl, temporalAddress }
}

export const DEFAULT_SESSION_SECRET = "moyai-dev-session-secret"

/** In-cluster placeholder, not an operator-chosen gateway, so no browser-facing links derive from it. */
export const DEFAULT_LITELLM_API_BASE = "http://litellm-gateway.litellm.svc.cluster.local:4000/v1"

const ConfigSchema = z.object({
  port: z.coerce.number().int().default(8787),
  httpDrainSeconds: z.coerce.number().int().min(1).max(2147483).default(45),
  host: z.string().default("0.0.0.0"),
  publicUrl: z.string().default("http://localhost:8787"),
  previewDomain: z.string().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).optional(),
  internalUrl: z.string().default("http://localhost:8787"),
  databaseUrl: z.string().trim().optional(),
  databasePoolMax: z.coerce.number().int().min(2).default(10),
  temporalEnabled: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  temporalCommandSequenceEnabled: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  temporalAddress: z.string().trim().min(1).default("127.0.0.1:7233"),
  temporalNamespace: z.string().trim().min(1).default("default"),
  temporalTaskQueue: z.string().trim().min(1).default("moyai-sessions"),
  temporalWorkflowBundle: z.string().trim().min(1).optional(),
  runtimeProfile: RuntimeProfileSchema.default("portable"),

  // OpenSandbox control plane
  openSandboxDomain: z.string().optional(),
  openSandboxApiKey: z.string().optional(),
  runnerBindPrivateKey: z.string().optional(),
  openSandboxProtocol: z.enum(["http", "https"]).default("http"),
  openSandboxReadyTimeoutSeconds: z.coerce.number().int().positive().default(180),
  openSandboxRequireRunnerSandboxId: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  openSandboxWarmPoolMin: z.coerce.number().int().min(0).default(2),
  openSandboxWarmPoolMax: z.coerce.number().int().min(0).default(10),
  openSandboxWarmPoolMaxConcurrentCreates: z.coerce.number().int().min(1).default(3),
  openSandboxReadyReserve: z.coerce.number().int().min(17).optional(),
  // queue keeps a durable caller's overflowing turn parked as queued until a
  // compatible ready warm sandbox appears; create falls back to one per turn.
  openSandboxWarmPoolOverflow: z.enum(["queue", "create"]).default("queue"),
  sandboxImage: z.string().optional(),
  /** Git sources server plugins may be installed from. Empty, the default, keeps server plugins off. */
  pluginSources: z.string().default("").transform(parsePluginSources),
  blueprintResources: BlueprintResourcesSchema.optional(),
  blueprintIdleTimeouts: BlueprintIdleTimeoutsSchema.optional(),
  releaseTaskSandboxesAfterTurn: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  sandboxTestServices: SandboxTestServicesSchema.optional(),
  blueprintPrepareCommands: BlueprintPrepareCommandsSchema.optional(),
  // Optional comma-separated runner endpoints for warm K8s Pod pool without CRDs
  sandboxEndpoints: z.string().optional(),
  sandboxRunnerPort: z.coerce.number().int().default(8788),
  sandboxIdleTimeoutSeconds: z.coerce.number().int().default(900),

  // AI Gateway (LiteLLM default)
  litellmApiBase: z.string().default(DEFAULT_LITELLM_API_BASE),
  litellmApiUrl: z.string().optional(),
  /** LITELLM_API_BASE when set explicitly for an accounts deployment without LITELLM_API_URL. */
  litellmSeedBase: z.string().optional(),
  gatewayLoginRegistration: z.string().optional(),
  litellmApiKey: z.string().default(""),
  gatewayRequestTagsEnabled: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  gatewayExtraRequestTags: z.array(z.string().regex(/^[\x20-\x7e]+$/, "Gateway tags must contain only printable ASCII characters")).default([]),
  anthropicApiKey: z.string().optional(),
  defaultModel: z.string().default("anthropic/claude-fable-5"),

  // GitHub repository access (per-user OAuth App or single org GitHub App installation).
  githubOrganization: z.string().optional(),
  githubAppId: z.string().optional(),
  githubAppSlug: z.string().optional(),
  githubAppPrivateKey: z.string().optional(),
  githubUserAppClientId: z.string().optional(),
  githubUserAppClientSecret: z.string().optional(),

  // Inbound automation verification (required outside isolated dev deployments).
  slackSigningSecret: z.string().min(1).optional(),
  slackApp: z.object({
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    signingSecret: z.string().min(1),
  }).optional(),
  /** Microsoft Teams bot (Azure Bot registration). Off unless both ID and password are set. */
  teams: z.object({
    appId: z.string().min(1),
    appPassword: z.string().min(1),
    tenantId: z.string().min(1).optional(),
    allowedTenants: z.array(z.string().min(1)),
  }).optional(),
  /** Linear agent app (OAuth app with agent session webhooks). Off unless all three are set. */
  linear: z.object({
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    webhookSecret: z.string().min(1),
  }).optional(),
  /** Overrides the public client "Add to Microsoft Teams" signs in with. */
  teamsSetupClientId: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
  // Inbound agent-to-agent (A2A) verification (required outside isolated dev deployments).
  a2aRegistration: z.enum(["auto", "manual"]).default("auto"),
  a2aSecret: z.string().min(1).optional(),
  a2aAdvertisedBaseUrl: z.string().refine(value => {
    if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false
    const url = new URL(value)
    return !url.username && !url.password && !url.href.includes("?") && !url.href.includes("#")
  }, "MOYAI_A2A_ADVERTISED_BASE_URL must be an HTTP or HTTPS URL without credentials, query or fragment.")
    .optional(),

  /** OAuth callbacks MCP clients may use, besides loopback addresses and the AI gateway's own. */

  // Durable object storage (S3-compatible)
  s3Bucket: z.string().optional(),
  s3Region: z.string().default("us-west-1"),
  s3Endpoint: z.string().optional(),
  // postgres (default without S3), s3 (default with MOYAI_S3_BUCKET) or local (development only).
  checkpointStorage: z.enum(["postgres", "s3", "local"]).optional(),
  checkpointMaxBytes: z.coerce.number().int().positive().max(1024 ** 3).optional(),
  localCheckpointDir: z.string().default("/tmp/moyai-checkpoints"),

  // Proxy mode verifies a shared secret from the deployment's identity-aware access proxy.
  // Accounts mode keeps users, roles and single sign-on settings in Moyai's database.
  authMode: z.enum(["accounts", "litellm", "proxy", "local", "dev"]).default("dev"),
  // Set only by the loopback launcher: its signed-in owner does not need workspace setup.
  localWorkspace: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  localHarnessAuthIds: z.string().default("").transform(value => value.split(",").map(id => id.trim()).filter(Boolean))
    .refine(ids => ids.every(id => ["claude-code", "codex", "antigravity", "copilot"].includes(id)), "Unknown local harness"),
  localGatewayEnabled: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  authProxySecret: z.string().min(32).optional(),
  sessionSecret: z.string().default(DEFAULT_SESSION_SECRET),
  // Accounts mode: single sign-on saved on startup when none is saved yet.
  ssoSeed: z.object({
    issuer: z.string(),
    clientId: z.string(),
    clientSecret: z.string().optional(),
    scopes: z.string().optional(),
    teamClaim: z.string().optional(),
    audience: z.string().optional(),
  }).optional(),

  // Workload identity: per-session OIDC tokens for cloud federation (AWS STS, GCP WIF, Vault).
  workloadIdentity: z.enum(["true", "false"]).default("false").transform(value => value === "true"),

  // The spoken Moyai voice, handed to every runner. See docs/spoken-voice.md.
  voiceEnv: z.record(z.string()).default({}),

  // OpenTelemetry
  otelEndpoint: z.string().optional(),
  otelServiceName: z.string().default("moyai-server"),

  // Static UI directory
  staticDir: z.string().optional(),
}).refine(config => config.openSandboxWarmPoolMin <= config.openSandboxWarmPoolMax, {
  path: ["openSandboxWarmPoolMax"],
  message: "OpenSandbox warm pool maximum must be at least its minimum",
})

export type AppConfig = z.infer<typeof ConfigSchema>
export type SsoSeed = NonNullable<AppConfig["ssoSeed"]>

function ssoSeed(env: NodeJS.ProcessEnv): SsoSeed | undefined {
  const issuer = env.MOYAI_SSO_ISSUER?.trim()
  if (!issuer) return undefined
  const clientId = env.MOYAI_SSO_CLIENT_ID?.trim()
  if (!clientId) throw new Error("MOYAI_SSO_ISSUER requires MOYAI_SSO_CLIENT_ID.")
  return {
    issuer: signInEndpoint(issuer, "MOYAI_SSO_ISSUER"),
    clientId,
    clientSecret: env.MOYAI_SSO_CLIENT_SECRET?.trim() || undefined,
    scopes: env.MOYAI_SSO_SCOPES?.trim() || undefined,
    teamClaim: env.MOYAI_SSO_TEAM_CLAIM?.trim() || undefined,
    audience: env.MOYAI_SSO_AUDIENCE?.trim() || undefined,
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  let litellmApiBase = env.LITELLM_API_BASE
  let litellmApiUrl: string | undefined
  let litellmSeedBase: string | undefined
  if (env.MOYAI_AUTH_MODE === "litellm") {
    const url = env.LITELLM_API_URL?.trim()
    if (!url) throw new Error("MOYAI_AUTH_MODE=litellm requires LITELLM_API_URL, e.g. https://gateway.example.com.")
    const gateway = signInEndpoint(url, "LITELLM_API_URL")
    litellmApiUrl = gateway
    litellmApiBase = gateway.endsWith("/v1") ? gateway : `${gateway}/v1`
  } else if (env.MOYAI_AUTH_MODE === "oidc") {
    throw new Error("Replace MOYAI_AUTH_MODE=oidc with MOYAI_AUTH_MODE=accounts, then configure single sign-on in Settings.")
  } else if (env.MOYAI_AUTH_MODE === "accounts") {
    const url = env.LITELLM_API_URL?.trim()
    if (url) {
      const gateway = gatewayRoot(url, "LITELLM_API_URL", { allowHttp: true })
      litellmApiUrl = gateway
      litellmApiBase = `${gateway}/v1`
    } else {
      litellmSeedBase = env.LITELLM_API_BASE?.trim() || undefined
    }
  } else if (env.MOYAI_GATEWAY_LOGIN?.trim().toLowerCase() === "true") {
    // A stale v1 deployment must not fall through to unauthenticated dev mode.
    throw new Error("Replace MOYAI_GATEWAY_LOGIN with MOYAI_AUTH_MODE=litellm and set LITELLM_API_URL.")
  }
  return ConfigSchema.parse({
    port: env.PORT,
    httpDrainSeconds: env.MOYAI_HTTP_DRAIN_SECONDS,
    host: env.HOST,
    publicUrl: env.MOYAI_PUBLIC_URL,
    previewDomain: env.MOYAI_PREVIEW_DOMAIN?.trim() || undefined,
    internalUrl: env.MOYAI_INTERNAL_URL?.trim() || env.MOYAI_PUBLIC_URL || undefined,
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.MOYAI_DATABASE_POOL_MAX?.trim() || undefined,
    temporalEnabled: env.MOYAI_TEMPORAL_ENABLED?.trim().toLowerCase(),
    temporalCommandSequenceEnabled: env.MOYAI_TEMPORAL_COMMAND_SEQUENCE_ENABLED?.trim().toLowerCase(),
    temporalAddress: env.MOYAI_TEMPORAL_ADDRESS,
    temporalNamespace: env.MOYAI_TEMPORAL_NAMESPACE,
    temporalTaskQueue: env.MOYAI_TEMPORAL_TASK_QUEUE,
    temporalWorkflowBundle: env.MOYAI_TEMPORAL_WORKFLOW_BUNDLE,
    runtimeProfile: env.MOYAI_RUNTIME_PROFILE,
    openSandboxDomain: env.OPENSANDBOX_DOMAIN,
    openSandboxApiKey: env.OPENSANDBOX_API_KEY,
    runnerBindPrivateKey: env.MOYAI_RUNNER_BIND_PRIVATE_KEY,
    openSandboxProtocol: env.OPENSANDBOX_PROTOCOL,
    openSandboxRequireRunnerSandboxId: env.MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID,
    openSandboxReadyReserve: env.MOYAI_OPENSANDBOX_READY_RESERVE?.trim() || undefined,
    sandboxImage: env.MOYAI_SANDBOX_IMAGE,
    pluginSources: env.MOYAI_PLUGIN_SOURCES,
    sandboxTestServices: sandboxTestServices(env),
    sandboxEndpoints: env.MOYAI_SANDBOX_ENDPOINTS,
    sandboxRunnerPort: env.MOYAI_SANDBOX_RUNNER_PORT,
    litellmApiBase,
    litellmApiUrl,
    litellmSeedBase,
    gatewayLoginRegistration: env.MOYAI_GATEWAY_LOGIN_REGISTRATION || undefined,
    litellmApiKey: env.LITELLM_API_KEY,
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    githubOrganization: env.GITHUB_ORGANIZATION,
    githubAppId: env.GITHUB_APP_ID,
    githubAppSlug: env.GITHUB_APP_SLUG,
    githubAppPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
    githubUserAppClientId: env.GITHUB_USER_APP_CLIENT_ID,
    githubUserAppClientSecret: env.GITHUB_USER_APP_CLIENT_SECRET,
    slackSigningSecret: env.SLACK_SIGNING_SECRET || undefined,
    slackApp: env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_SIGNING_SECRET
      ? { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET, signingSecret: env.SLACK_SIGNING_SECRET }
      : undefined,
    teams: env.TEAMS_APP_ID?.trim() && env.TEAMS_APP_PASSWORD
      ? {
        appId: env.TEAMS_APP_ID.trim(), appPassword: env.TEAMS_APP_PASSWORD,
        tenantId: env.TEAMS_TENANT_ID?.trim() || undefined,
        // The home tenant is always accepted; TEAMS_ALLOWED_TENANTS adds others.
        allowedTenants: [...new Set([env.TEAMS_TENANT_ID?.trim(), ...parseIdList(env.TEAMS_ALLOWED_TENANTS)].filter(id => !!id))] as string[],
      }
      : undefined,
    linear: env.LINEAR_CLIENT_ID?.trim() && env.LINEAR_CLIENT_SECRET?.trim() && env.LINEAR_WEBHOOK_SECRET?.trim()
      ? { clientId: env.LINEAR_CLIENT_ID.trim(), clientSecret: env.LINEAR_CLIENT_SECRET.trim(), webhookSecret: env.LINEAR_WEBHOOK_SECRET.trim() }
      : undefined,
    teamsSetupClientId: env.MOYAI_TEAMS_SETUP_CLIENT_ID?.trim() || undefined,
    webhookSecret: env.MOYAI_WEBHOOK_SECRET || undefined,
    a2aRegistration: env.MOYAI_A2A_REGISTRATION,
    a2aSecret: env.MOYAI_A2A_SECRET || undefined,
    a2aAdvertisedBaseUrl: env.MOYAI_A2A_ADVERTISED_BASE_URL?.trim() || undefined,
    s3Bucket: env.MOYAI_S3_BUCKET,
    s3Region: env.AWS_REGION ?? env.MOYAI_S3_REGION,
    s3Endpoint: env.MOYAI_S3_ENDPOINT,
    checkpointStorage: env.MOYAI_CHECKPOINT_STORAGE?.trim() || undefined,
    localCheckpointDir: env.MOYAI_LOCAL_CHECKPOINT_DIR,
    authMode: env.MOYAI_AUTH_MODE,
    localWorkspace: env.MOYAI_LOCAL_WORKSPACE,
    localHarnessAuthIds: env.MOYAI_LOCAL_HARNESS_AUTH_IDS,
    localGatewayEnabled: env.MOYAI_LOCAL_GATEWAY_ENABLED,
    authProxySecret: env.MOYAI_AUTH_PROXY_SECRET,
    sessionSecret: env.MOYAI_SESSION_SECRET,
    ssoSeed: env.MOYAI_AUTH_MODE === "accounts" ? ssoSeed(env) : undefined,
    workloadIdentity: env.MOYAI_WORKLOAD_IDENTITY?.trim().toLowerCase() || undefined,
    voiceEnv: Object.fromEntries(["MOYAI_VOICE_MODEL", "MOYAI_VOICE", "MOYAI_VOICE_STYLE"]
      .flatMap(name => env[name]?.trim() ? [[name, env[name].trim()]] : [])),
    otelEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: env.OTEL_SERVICE_NAME,
    staticDir: env.MOYAI_STATIC_DIR,
  })
}
