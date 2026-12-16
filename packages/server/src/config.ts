import { z } from "zod"
import { DEFAULT_BLUEPRINTS, McpEndpointSchema, RuntimeProfileSchema } from "@moyai/shared"
import { signInEndpoint } from "./gateway/url.js"

const CpuLimit = z.union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(/^\d+(?:m|\.\d{1,3})?$/, "Use CPU cores or millicores, e.g. 4 or 500m"))
  .refine(value => parseFloat(value) > 0, "CPU must be positive")

const MemoryLimit = z.string()
  .regex(/^\d+(?:\.\d+)?(?:[KMGTPE]i|[kMGTPE])$/, "Include a memory unit, e.g. 512Mi or 32Gi")
  .refine(value => parseFloat(value) > 0, "Memory must be positive")

const BlueprintResourcesSchema = z.record(
  z.string().refine(id => DEFAULT_BLUEPRINTS.some(b => b.id === id), "Unknown blueprint ID"),
  z.object({ cpu: CpuLimit.optional(), memory: MemoryLimit.optional() }).strict(),
)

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
  host: z.string().default("0.0.0.0"),
  publicUrl: z.string().default("http://localhost:8787"),
  internalUrl: z.string().trim().min(1).optional(),
  databaseUrl: z.string().trim().optional(),
  temporalEnabled: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  temporalAddress: z.string().trim().min(1).default("127.0.0.1:7233"),
  temporalNamespace: z.string().trim().min(1).default("default"),
  temporalTaskQueue: z.string().trim().min(1).default("moyai-sessions"),
  runtimeProfile: RuntimeProfileSchema.default("portable"),

  // OpenSandbox control plane
  openSandboxDomain: z.string().optional(),
  openSandboxApiKey: z.string().optional(),
  openSandboxProtocol: z.enum(["http", "https"]).default("http"),
  sandboxImage: z.string().optional(),
  fastSandboxImage: z.string().optional(),
  blueprintResources: BlueprintResourcesSchema.optional(),
  sessionKeepAwakeLimit: z.coerce.number().int().min(0).default(3),
  sessionMaxDepth: z.coerce.number().int().min(1).default(5),
  sessionRunningLimit: z.coerce.number().int().min(1).default(10),
  setupAddonsSnippet: z.string().default(
    "# LiteLLM Factory add-ons: memory, skills, watch, slack\ncurl -fsSL https://raw.githubusercontent.com/BerriAI/litellm-factory-addons/main/install.sh | bash",
  ),
  hindsightMcp: z.record(z.record(HindsightEndpoint)).optional(),
  // Optional comma-separated runner endpoints for warm K8s Pod pool without CRDs
  sandboxEndpoints: z.string().optional(),
  sandboxRunnerPort: z.coerce.number().int().default(8788),
  sandboxIdleTimeoutSeconds: z.coerce.number().int().default(900),

  // AI Gateway (LiteLLM default)
  litellmApiBase: z.string().default("http://litellm-gateway.litellm.svc.cluster.local:4000/v1"),
  litellmApiUrl: z.string().optional(),
  gatewayLoginRegistration: z.string().optional(),
  litellmApiKey: z.string().default(""),
  anthropicApiKey: z.string().optional(),
  defaultModel: z.string().default("gpt-6.2-sol"),

  // GitHub repository access (per-user OAuth App or single org GitHub App installation).
  githubOrganization: z.string().optional(),
  githubAppId: z.string().optional(),
  githubAppSlug: z.string().optional(),
  githubAppPrivateKey: z.string().optional(),
  githubUserAppClientId: z.string().optional(),
  githubUserAppClientSecret: z.string().optional(),

  // Inbound automation verification (required outside isolated dev deployments).
  slackSigningSecret: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),

  // Durable object storage (S3-compatible)
  s3Bucket: z.string().optional(),
  s3Region: z.string().default("us-west-1"),
  s3Endpoint: z.string().optional(),
  localCheckpointDir: z.string().default("/tmp/moyai-checkpoints"),

  // Proxy mode verifies a shared secret from the deployment's identity-aware access proxy.
  authMode: z.enum(["litellm", "proxy", "oidc", "local", "dev"]).default("dev"),
  authProxySecret: z.string().min(32).optional(),
  adminEmails: z.array(z.string()).default([]),
  oidcIssuer: z.string().optional(),
  oidcClientId: z.string().optional(),
  oidcClientSecret: z.string().optional(),
  oidcScopes: z.string().default("openid profile email offline_access"),
  oidcTeamClaim: z.string().default("groups"),
  oidcAudience: z.string().optional(),
  sessionSecret: z.string().default(DEFAULT_SESSION_SECRET),

  // OpenTelemetry
  otelEndpoint: z.string().optional(),
  otelServiceName: z.string().default("moyai-server"),

  // Static UI directory
  staticDir: z.string().optional(),
})

export type AppConfig = z.infer<typeof ConfigSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  let litellmApiBase = env.LITELLM_API_BASE
  let litellmApiUrl: string | undefined
  let oidcIssuer = env.MOYAI_OIDC_ISSUER?.trim() || undefined
  const oidcClientId = env.MOYAI_OIDC_CLIENT_ID?.trim() || undefined
  if (env.MOYAI_AUTH_MODE === "litellm") {
    const url = env.LITELLM_API_URL?.trim()
    if (!url) throw new Error("MOYAI_AUTH_MODE=litellm requires LITELLM_API_URL, e.g. https://gateway.example.com.")
    const gateway = signInEndpoint(url, "LITELLM_API_URL")
    litellmApiUrl = gateway
    litellmApiBase = gateway.endsWith("/v1") ? gateway : `${gateway}/v1`
  } else if (env.MOYAI_AUTH_MODE === "oidc") {
    if (!oidcIssuer) throw new Error("MOYAI_AUTH_MODE=oidc requires MOYAI_OIDC_ISSUER, e.g. https://idp.example.com.")
    oidcIssuer = signInEndpoint(oidcIssuer, "MOYAI_OIDC_ISSUER")
    if (!oidcClientId) throw new Error("MOYAI_AUTH_MODE=oidc requires MOYAI_OIDC_CLIENT_ID.")
    const url = env.LITELLM_API_URL?.trim()
    if (url) {
      const gateway = signInEndpoint(url, "LITELLM_API_URL")
      litellmApiUrl = gateway
      litellmApiBase = gateway.endsWith("/v1") ? gateway : `${gateway}/v1`
    }
  } else if (env.MOYAI_GATEWAY_LOGIN?.trim().toLowerCase() === "true") {
    // A stale v1 deployment must not fall through to unauthenticated dev mode.
    throw new Error("Replace MOYAI_GATEWAY_LOGIN with MOYAI_AUTH_MODE=litellm and set LITELLM_API_URL.")
  }
  return ConfigSchema.parse({
    port: env.PORT,
    host: env.HOST,
    publicUrl: env.MOYAI_PUBLIC_URL,
    internalUrl: env.MOYAI_INTERNAL_URL,
    databaseUrl: env.DATABASE_URL,
    temporalEnabled: env.MOYAI_TEMPORAL_ENABLED?.trim().toLowerCase(),
    temporalAddress: env.MOYAI_TEMPORAL_ADDRESS,
    temporalNamespace: env.MOYAI_TEMPORAL_NAMESPACE,
    temporalTaskQueue: env.MOYAI_TEMPORAL_TASK_QUEUE,
    runtimeProfile: env.MOYAI_RUNTIME_PROFILE,
    openSandboxDomain: env.OPENSANDBOX_DOMAIN,
    openSandboxApiKey: env.OPENSANDBOX_API_KEY,
    openSandboxProtocol: env.OPENSANDBOX_PROTOCOL,
    sandboxImage: env.MOYAI_SANDBOX_IMAGE,
    fastSandboxImage: env.MOYAI_FAST_SANDBOX_IMAGE,
    blueprintResources: parseJsonSetting(env.MOYAI_BLUEPRINT_RESOURCES, "MOYAI_BLUEPRINT_RESOURCES"),
    sessionKeepAwakeLimit: env.MOYAI_KEEP_AWAKE_LIMIT,
    sessionMaxDepth: env.MOYAI_SESSION_MAX_DEPTH,
    sessionRunningLimit: env.MOYAI_SESSION_RUNNING_LIMIT,
    setupAddonsSnippet: env.MOYAI_SETUP_ADDONS_SNIPPET,
    hindsightMcp: parseJsonSetting(env.MOYAI_HINDSIGHT_MCP, "MOYAI_HINDSIGHT_MCP"),
    sandboxEndpoints: env.MOYAI_SANDBOX_ENDPOINTS,
    sandboxRunnerPort: env.MOYAI_SANDBOX_RUNNER_PORT,
    sandboxIdleTimeoutSeconds: env.MOYAI_SANDBOX_IDLE_TIMEOUT_SECONDS,
    litellmApiBase,
    litellmApiUrl,
    gatewayLoginRegistration: env.MOYAI_GATEWAY_LOGIN_REGISTRATION || undefined,
    litellmApiKey: env.LITELLM_API_KEY,
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    defaultModel: env.MOYAI_DEFAULT_MODEL,
    githubOrganization: env.GITHUB_ORGANIZATION,
    githubAppId: env.GITHUB_APP_ID,
    githubAppSlug: env.GITHUB_APP_SLUG,
    githubAppPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
    githubUserAppClientId: env.GITHUB_USER_APP_CLIENT_ID,
    githubUserAppClientSecret: env.GITHUB_USER_APP_CLIENT_SECRET,
    slackSigningSecret: env.SLACK_SIGNING_SECRET || undefined,
    webhookSecret: env.MOYAI_WEBHOOK_SECRET || undefined,
    s3Bucket: env.MOYAI_S3_BUCKET,
    s3Region: env.AWS_REGION ?? env.MOYAI_S3_REGION,
    s3Endpoint: env.MOYAI_S3_ENDPOINT,
    localCheckpointDir: env.MOYAI_LOCAL_CHECKPOINT_DIR,
    authMode: env.MOYAI_AUTH_MODE,
    authProxySecret: env.MOYAI_AUTH_PROXY_SECRET,
    adminEmails: env.MOYAI_ADMIN_EMAILS
      ? env.MOYAI_ADMIN_EMAILS.split(",").map(email => email.trim().toLowerCase()).filter(Boolean)
      : undefined,
    oidcIssuer,
    oidcClientId,
    oidcClientSecret: env.MOYAI_OIDC_CLIENT_SECRET || undefined,
    oidcScopes: env.MOYAI_OIDC_SCOPES || undefined,
    oidcTeamClaim: env.MOYAI_OIDC_TEAM_CLAIM || undefined,
    oidcAudience: env.MOYAI_OIDC_AUDIENCE?.trim() || undefined,
    sessionSecret: env.MOYAI_SESSION_SECRET,
    otelEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: env.OTEL_SERVICE_NAME,
    staticDir: env.MOYAI_STATIC_DIR,
  })
}
