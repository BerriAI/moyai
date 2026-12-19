import pg from "pg"
import { z } from "zod"
import { BlueprintSchema, DEFAULT_BLUEPRINTS, McpEndpointSchema, PrepareCommands, RuntimeProfileSchema } from "@moyai/shared"
import { gatewayRoot, signInEndpoint } from "./gateway/url.js"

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

const MemoryLimit = z.string()
  .regex(/^\d+(?:\.\d+)?(?:[KMGTPE]i|[kMGTPE])$/, "Include a memory unit, e.g. 512Mi or 32Gi")
  .refine(value => parseFloat(value) > 0, "Memory must be positive")

// Per-blueprint override maps may reference operator-defined custom blueprints,
// so their IDs are validated against the merged catalog in loadConfig, after
// MOYAI_CUSTOM_BLUEPRINTS has been parsed, rather than inside these schemas.
const BlueprintId = z.string().min(1)
const BlueprintResourcesSchema = z.record(
  BlueprintId,
  z.object({ cpu: CpuQuantity.optional(), cpuRequest: CpuQuantity.optional(), memory: MemoryLimit.optional() }).strict(),
)
const BlueprintPrepareCommandsSchema = z.record(BlueprintId, PrepareCommands)
const BlueprintIdleTimeoutsSchema = z.record(BlueprintId, z.number().int().nonnegative())

// Operator-defined sandbox blueprints (MOYAI_CUSTOM_BLUEPRINTS), merged into the
// catalog alongside DEFAULT_BLUEPRINTS. Resources, idle timeouts and prepare
// commands come from the per-blueprint override maps keyed by the custom ID;
// every other field inherits the BlueprintSchema defaults.
const CustomBlueprintsSchema = z.array(
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "Custom blueprint IDs use lowercase letters, digits, dots, dashes and underscores"),
    name: z.string().trim().min(1),
    description: z.string().optional(),
    imageRef: z.string().trim().min(1),
    runtimeProfile: RuntimeProfileSchema.optional(),
    env: z.record(z.string()).optional(),
  }).strict(),
).superRefine((blueprints, ctx) => {
  const seen = new Set(DEFAULT_BLUEPRINTS.map(blueprint => blueprint.id))
  blueprints.forEach((blueprint, index) => {
    if (seen.has(blueprint.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, "id"],
        message: DEFAULT_BLUEPRINTS.some(b => b.id === blueprint.id)
          ? `Custom blueprint ID '${blueprint.id}' is already a built-in blueprint`
          : `Duplicate custom blueprint ID '${blueprint.id}'`,
      })
    }
    seen.add(blueprint.id)
  })
}).transform(blueprints => blueprints.map(blueprint => BlueprintSchema.parse(blueprint)))

// QA test services forwarded to sandbox turns of explicitly configured QA bots
// on explicitly opted-in blueprints. They are kept out of the blueprint catalog
// and the sandbox creation spec.
const SandboxTestServicesSchema = z.object({
  blueprints: z.array(BlueprintId).min(1),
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

const HindsightEndpoint = McpEndpointSchema.extend({
  url: z.string().transform(value => signInEndpoint(value, "MOYAI_HINDSIGHT_MCP"))
    .refine(url => /\/mcp\/[a-zA-Z0-9_.:-]+$/.test(new URL(url).pathname), "Expected a single Hindsight bank endpoint")
    .transform(url => `${url}/`),
})

function parseJsonSetting(raw: string | undefined, setting: string): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`${setting} must be a JSON object`)
  }
}

export const DEFAULT_SESSION_SECRET = "moyai-dev-session-secret"

const ConfigSchema = z.object({
  port: z.coerce.number().int().default(8787),
  httpDrainSeconds: z.coerce.number().int().min(1).max(2147483).default(45),
  host: z.string().default("0.0.0.0"),
  publicUrl: z.string().default("http://localhost:8787"),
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
  customBlueprints: CustomBlueprintsSchema.optional(),
  blueprintResources: BlueprintResourcesSchema.optional(),
  blueprintIdleTimeouts: BlueprintIdleTimeoutsSchema.optional(),
  releaseTaskSandboxesAfterTurn: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  sandboxTestServices: SandboxTestServicesSchema.optional(),
  hindsightMcp: z.record(z.record(HindsightEndpoint)).optional(),
  blueprintPrepareCommands: BlueprintPrepareCommandsSchema.optional(),
  // Optional comma-separated runner endpoints for warm K8s Pod pool without CRDs
  sandboxEndpoints: z.string().optional(),
  sandboxRunnerPort: z.coerce.number().int().default(8788),
  sandboxIdleTimeoutSeconds: z.coerce.number().int().default(900),

  // AI Gateway (LiteLLM default)
  litellmApiBase: z.string().default("http://litellm-gateway.litellm.svc.cluster.local:4000/v1"),
  litellmApiUrl: z.string().optional(),
  /** LITELLM_API_BASE when set explicitly for an accounts deployment without LITELLM_API_URL. */
  litellmSeedBase: z.string().optional(),
  gatewayLoginRegistration: z.string().optional(),
  litellmApiKey: z.string().default(""),
  gatewayRequestTagsEnabled: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  gatewayExtraRequestTags: z.array(z.string().regex(/^[\x20-\x7e]+$/, "Gateway tags must contain only printable ASCII characters")),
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
  webhookSecret: z.string().min(1).optional(),
  // Inbound agent-to-agent (A2A) verification (required outside isolated dev deployments).
  a2aSecret: z.string().min(1).optional(),
  a2aAdvertisedBaseUrl: z.string().refine(value => {
    if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false
    const url = new URL(value)
    return !url.username && !url.password && !url.href.includes("?") && !url.href.includes("#")
  }, "MOYAI_A2A_ADVERTISED_BASE_URL must be an HTTP or HTTPS URL without credentials, query or fragment.")
    .optional(),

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

// Per-blueprint settings are validated here, against the merged catalog of
// built-in and custom blueprints, so the override maps accept custom IDs.
function validateBlueprintReferences(config: AppConfig) {
  const blueprints = new Map(
    [...DEFAULT_BLUEPRINTS, ...config.customBlueprints ?? []].map(blueprint => [blueprint.id, blueprint]),
  )
  const references: Array<[string, Iterable<string>]> = [
    ["blueprintResources (MOYAI_BLUEPRINT_RESOURCES)", Object.keys(config.blueprintResources ?? {})],
    ["blueprintIdleTimeouts (MOYAI_BLUEPRINT_IDLE_TIMEOUTS)", Object.keys(config.blueprintIdleTimeouts ?? {})],
    ["blueprintPrepareCommands (MOYAI_BLUEPRINT_PREPARE_COMMANDS)", Object.keys(config.blueprintPrepareCommands ?? {})],
    ["sandboxTestServices (MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS)", config.sandboxTestServices?.blueprints ?? []],
  ]
  for (const [setting, ids] of references) {
    for (const id of ids) {
      if (!blueprints.has(id)) throw new Error(`Unknown blueprint ID '${id}' in ${setting}`)
    }
  }
  for (const [id, override] of Object.entries(config.blueprintResources ?? {})) {
    if (override.cpuRequest === undefined) continue
    const request = cpuMillicores(override.cpuRequest)
    const limit = cpuMillicores(override.cpu ?? blueprints.get(id)!.cpuLimit)
    if (request !== undefined && limit !== undefined && request > limit) {
      throw new Error(`CPU request must not exceed the CPU limit for blueprint '${id}'`)
    }
  }
}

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
  const legacyWarmPoolSize = env.MOYAI_OPENSANDBOX_WARM_POOL_SIZE?.trim()
  const warmPoolMin = env.MOYAI_OPENSANDBOX_WARM_POOL_MIN?.trim()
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
  const config = ConfigSchema.parse({
    port: env.PORT,
    httpDrainSeconds: env.MOYAI_HTTP_DRAIN_SECONDS,
    host: env.HOST,
    publicUrl: env.MOYAI_PUBLIC_URL,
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
    openSandboxReadyTimeoutSeconds: env.MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS || undefined,
    openSandboxRequireRunnerSandboxId: env.MOYAI_OPENSANDBOX_REQUIRE_RUNNER_SANDBOX_ID,
    openSandboxWarmPoolMin: warmPoolMin || legacyWarmPoolSize || undefined,
    openSandboxWarmPoolMax: env.MOYAI_OPENSANDBOX_WARM_POOL_MAX?.trim()
      || (!warmPoolMin && legacyWarmPoolSize && (legacyWarmPoolSize === "0" || Number(legacyWarmPoolSize) > 10)
        ? legacyWarmPoolSize : undefined),
    openSandboxWarmPoolMaxConcurrentCreates: env.MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES?.trim() || undefined,
    openSandboxReadyReserve: env.MOYAI_OPENSANDBOX_READY_RESERVE?.trim() || undefined,
    openSandboxWarmPoolOverflow: env.MOYAI_OPENSANDBOX_WARM_POOL_OVERFLOW?.trim() || undefined,
    sandboxImage: env.MOYAI_SANDBOX_IMAGE,
    customBlueprints: parseJsonSetting(env.MOYAI_CUSTOM_BLUEPRINTS, "MOYAI_CUSTOM_BLUEPRINTS"),
    blueprintResources: parseJsonSetting(env.MOYAI_BLUEPRINT_RESOURCES, "MOYAI_BLUEPRINT_RESOURCES"),
    blueprintIdleTimeouts: parseJsonSetting(env.MOYAI_BLUEPRINT_IDLE_TIMEOUTS, "MOYAI_BLUEPRINT_IDLE_TIMEOUTS"),
    releaseTaskSandboxesAfterTurn: env.MOYAI_RELEASE_TASK_SANDBOXES_AFTER_TURN,
    sandboxTestServices: sandboxTestServices(env),
    hindsightMcp: parseJsonSetting(env.MOYAI_HINDSIGHT_MCP, "MOYAI_HINDSIGHT_MCP"),
    blueprintPrepareCommands: parseJsonSetting(env.MOYAI_BLUEPRINT_PREPARE_COMMANDS, "MOYAI_BLUEPRINT_PREPARE_COMMANDS"),
    sandboxEndpoints: env.MOYAI_SANDBOX_ENDPOINTS,
    sandboxRunnerPort: env.MOYAI_SANDBOX_RUNNER_PORT,
    sandboxIdleTimeoutSeconds: env.MOYAI_SANDBOX_IDLE_TIMEOUT_SECONDS,
    litellmApiBase,
    litellmApiUrl,
    litellmSeedBase,
    gatewayLoginRegistration: env.MOYAI_GATEWAY_LOGIN_REGISTRATION || undefined,
    litellmApiKey: env.LITELLM_API_KEY,
    gatewayRequestTagsEnabled: env.MOYAI_GATEWAY_REQUEST_TAGS_ENABLED?.trim().toLowerCase() || undefined,
    gatewayExtraRequestTags: parseIdList(env.MOYAI_GATEWAY_EXTRA_REQUEST_TAGS),
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    defaultModel: env.MOYAI_DEFAULT_MODEL,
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
    webhookSecret: env.MOYAI_WEBHOOK_SECRET || undefined,
    a2aSecret: env.MOYAI_A2A_SECRET || undefined,
    a2aAdvertisedBaseUrl: env.MOYAI_A2A_ADVERTISED_BASE_URL?.trim() || undefined,
    s3Bucket: env.MOYAI_S3_BUCKET,
    s3Region: env.AWS_REGION ?? env.MOYAI_S3_REGION,
    s3Endpoint: env.MOYAI_S3_ENDPOINT,
    checkpointStorage: env.MOYAI_CHECKPOINT_STORAGE?.trim() || undefined,
    checkpointMaxBytes: env.MOYAI_CHECKPOINT_MAX_BYTES?.trim() || undefined,
    localCheckpointDir: env.MOYAI_LOCAL_CHECKPOINT_DIR,
    authMode: env.MOYAI_AUTH_MODE,
    authProxySecret: env.MOYAI_AUTH_PROXY_SECRET,
    sessionSecret: env.MOYAI_SESSION_SECRET,
    ssoSeed: env.MOYAI_AUTH_MODE === "accounts" ? ssoSeed(env) : undefined,
    workloadIdentity: env.MOYAI_WORKLOAD_IDENTITY?.trim().toLowerCase() || undefined,
    otelEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: env.OTEL_SERVICE_NAME,
    staticDir: env.MOYAI_STATIC_DIR,
  })
  validateBlueprintReferences(config)
  return config
}
