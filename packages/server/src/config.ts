import { z } from "zod"
import { RuntimeProfileSchema } from "@moyai/shared"

const ConfigSchema = z.object({
  port: z.coerce.number().int().default(8787),
  host: z.string().default("0.0.0.0"),
  publicUrl: z.string().default("http://localhost:8787"),
  databaseUrl: z.string().optional(),
  runtimeProfile: RuntimeProfileSchema.default("portable"),

  // OpenSandbox control plane
  openSandboxDomain: z.string().optional(),
  openSandboxApiKey: z.string().optional(),
  openSandboxProtocol: z.enum(["http", "https"]).default("http"),
  sandboxImage: z.string().optional(),
  // Optional comma-separated runner endpoints for warm K8s Pod pool without CRDs
  sandboxEndpoints: z.string().optional(),
  sandboxRunnerPort: z.coerce.number().int().default(8788),
  sandboxIdleTimeoutSeconds: z.coerce.number().int().default(900),

  // AI Gateway (LiteLLM default)
  litellmApiBase: z.string().default("http://litellm-gateway.litellm.svc.cluster.local:4000/v1"),
  litellmApiKey: z.string().default(""),
  anthropicApiKey: z.string().optional(),
  defaultModel: z.string().default("gpt-6.2-sol"),

  // Durable object storage (S3-compatible)
  s3Bucket: z.string().optional(),
  s3Region: z.string().default("us-west-1"),
  s3Endpoint: z.string().optional(),
  localCheckpointDir: z.string().default("/tmp/moyai-checkpoints"),

  // Auth (OIDC default, dev/local for self-hosted quickstart)
  authMode: z.enum(["oidc", "local", "dev"]).default("dev"),
  oidcIssuer: z.string().optional(),
  oidcClientId: z.string().optional(),
  oidcClientSecret: z.string().optional(),
  sessionSecret: z.string().default("moyai-dev-session-secret"),

  // OpenTelemetry
  otelEndpoint: z.string().optional(),
  otelServiceName: z.string().default("moyai-server"),

  // Static UI directory
  staticDir: z.string().optional(),
})

export type AppConfig = z.infer<typeof ConfigSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return ConfigSchema.parse({
    port: env.PORT,
    host: env.HOST,
    publicUrl: env.MOYAI_PUBLIC_URL,
    databaseUrl: env.DATABASE_URL,
    runtimeProfile: env.MOYAI_RUNTIME_PROFILE,
    openSandboxDomain: env.OPENSANDBOX_DOMAIN,
    openSandboxApiKey: env.OPENSANDBOX_API_KEY,
    openSandboxProtocol: env.OPENSANDBOX_PROTOCOL,
    sandboxImage: env.MOYAI_SANDBOX_IMAGE,
    sandboxEndpoints: env.MOYAI_SANDBOX_ENDPOINTS,
    sandboxRunnerPort: env.MOYAI_SANDBOX_RUNNER_PORT,
    sandboxIdleTimeoutSeconds: env.MOYAI_SANDBOX_IDLE_TIMEOUT_SECONDS,
    litellmApiBase: env.LITELLM_API_BASE,
    litellmApiKey: env.LITELLM_API_KEY,
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    defaultModel: env.MOYAI_DEFAULT_MODEL,
    s3Bucket: env.MOYAI_S3_BUCKET,
    s3Region: env.AWS_REGION ?? env.MOYAI_S3_REGION,
    s3Endpoint: env.MOYAI_S3_ENDPOINT,
    localCheckpointDir: env.MOYAI_LOCAL_CHECKPOINT_DIR,
    authMode: env.MOYAI_AUTH_MODE,
    oidcIssuer: env.MOYAI_OIDC_ISSUER,
    oidcClientId: env.MOYAI_OIDC_CLIENT_ID,
    oidcClientSecret: env.MOYAI_OIDC_CLIENT_SECRET,
    sessionSecret: env.MOYAI_SESSION_SECRET,
    otelEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: env.OTEL_SERVICE_NAME,
    staticDir: env.MOYAI_STATIC_DIR,
  })
}
