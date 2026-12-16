import { z } from "zod"

export const RuntimeProfileSchema = z.enum(["portable", "fast-sandbox"])
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>

export const HarnessScopeSchema = z.enum(["builtin", "organization", "personal"])
export type HarnessScope = z.infer<typeof HarnessScopeSchema>

export const HarnessFlavorSchema = z.enum(["claude", "codex", "opencode", "hermes", "custom"])
export type HarnessFlavor = z.infer<typeof HarnessFlavorSchema>

export const HarnessCapabilitiesSchema = z.object({
  acpVersion: z.string().default("1"),
  supportsLoadSession: z.boolean().default(true),
  supportsResume: z.boolean().default(true),
  supportsInterrupt: z.boolean().default(true),
  supportsPermissions: z.boolean().default(true),
  supportsStreaming: z.boolean().default(true),
  supportsComputerUse: z.boolean().default(false),
})
export type HarnessCapabilities = z.infer<typeof HarnessCapabilitiesSchema>

export const HarnessEntrySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  version: z.string(),
  scope: HarnessScopeSchema.default("builtin"),
  ownerId: z.string().nullable().default(null),
  flavor: HarnessFlavorSchema.default("custom"),
  adapterType: z.enum(["acp", "native"]).default("acp"),
  command: z.string(),
  args: z.array(z.string()).default([]),
  installScript: z.string().default(""),
  env: z.record(z.string()).default({}),
  disableNativeSubagents: z.boolean().default(true),
  nativeStatePaths: z.array(z.string()).default([]),
  capabilities: HarnessCapabilitiesSchema,
  certified: z.boolean().default(true),
  description: z.string().default(""),
  updatedAt: z.string().optional(),
})
export type HarnessEntry = z.infer<typeof HarnessEntrySchema>

export const SetupScriptsViewSchema = z.object({
  organization: z.string(),
  personal: z.string(),
  personalEnabled: z.boolean(),
  canEditOrganization: z.boolean(),
  snippet: z.string(),
})
export type SetupScriptsView = z.infer<typeof SetupScriptsViewSchema>

export const PrepareCommands = z.array(z.string().max(8192).refine(command => command.trim().length > 0)).max(32)

export const BlueprintSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(""),
  imageRef: z.string(),
  runtimeProfile: RuntimeProfileSchema.default("portable"),
  dockerEnabled: z.boolean().default(false),
  cpuLimit: z.string().default("2"),
  // Scheduler CPU reservation; without it the sandbox requests its full cpuLimit.
  cpuRequest: z.string().optional(),
  memoryLimit: z.string().default("4Gi"),
  warmPoolMin: z.number().int().min(0).default(1),
  warmPoolMax: z.number().int().min(1).default(5),
  idleTimeoutSeconds: z.number().int().min(30).default(900),
  repoUrl: z.string().nullable().default(null),
  prepareCommands: PrepareCommands.default([]),
  env: z.record(z.string()).default({}),
})
export type Blueprint = z.infer<typeof BlueprintSchema>

export const DEFAULT_HARNESSES: HarnessEntry[] = [
  {
    id: "claude-code",
    slug: "claude-code",
    name: "Claude Code",
    version: "0.118.0",
    scope: "builtin",
    ownerId: null,
    flavor: "claude",
    adapterType: "acp",
    command: "claude-code-acp",
    args: [],
    installScript: "",
    env: {},
    disableNativeSubagents: true,
    nativeStatePaths: [".claude"],
    capabilities: {
      acpVersion: "1",
      supportsLoadSession: true,
      supportsResume: true,
      supportsInterrupt: true,
      supportsPermissions: true,
      supportsStreaming: true,
      supportsComputerUse: true,
    },
    certified: true,
    description: "Anthropic Claude Code via Zed ACP v1 stdio adapter",
  },
  {
    id: "codex",
    slug: "codex",
    name: "Codex",
    version: "2.16.0",
    scope: "builtin",
    ownerId: null,
    flavor: "codex",
    adapterType: "acp",
    command: "codex-acp",
    args: [],
    installScript: "",
    env: {},
    disableNativeSubagents: true,
    nativeStatePaths: [".codex"],
    capabilities: {
      acpVersion: "1",
      supportsLoadSession: true,
      supportsResume: true,
      supportsInterrupt: true,
      supportsPermissions: true,
      supportsStreaming: true,
      supportsComputerUse: true,
    },
    certified: true,
    description: "OpenAI Codex via ACP v1 stdio adapter",
  },
  {
    id: "hermes",
    slug: "hermes",
    name: "Hermes",
    version: "1.0.0",
    scope: "builtin",
    ownerId: null,
    flavor: "hermes",
    adapterType: "acp",
    command: "hermes",
    args: ["acp"],
    installScript: "",
    env: {},
    disableNativeSubagents: true,
    nativeStatePaths: [".hermes"],
    capabilities: {
      acpVersion: "1",
      supportsLoadSession: true,
      supportsResume: true,
      supportsInterrupt: true,
      supportsPermissions: true,
      supportsStreaming: true,
      supportsComputerUse: false,
    },
    certified: true,
    description: "Hermes coding harness via native ACP v1 stdio mode",
  },
  {
    id: "custom",
    slug: "custom",
    name: "Custom ACP Harness",
    version: "1.0.0",
    scope: "builtin",
    ownerId: null,
    flavor: "custom",
    adapterType: "acp",
    command: "moyai-custom-acp",
    args: [],
    installScript: "",
    env: {},
    disableNativeSubagents: true,
    nativeStatePaths: [".moyai-harness"],
    capabilities: {
      acpVersion: "1",
      supportsLoadSession: true,
      supportsResume: true,
      supportsInterrupt: true,
      supportsPermissions: true,
      supportsStreaming: true,
      supportsComputerUse: false,
    },
    certified: false,
    description: "Bring your own ACP v1 compliant coding harness",
  },
]

export const DEFAULT_BLUEPRINTS: Blueprint[] = [
  {
    id: "portable-default",
    name: "Portable Kubernetes (Default)",
    description: "Warm Pod pool on any standard Kubernetes cluster with S3 workspace checkpoints",
    imageRef: "moyai-sandbox:v2",
    runtimeProfile: "portable",
    dockerEnabled: false,
    cpuLimit: "1",
    cpuRequest: "500m",
    memoryLimit: "4Gi",
    warmPoolMin: 1,
    warmPoolMax: 3,
    idleTimeoutSeconds: 900,
    repoUrl: null,
    prepareCommands: [],
    env: {},
  },
  {
    id: "fast-sandbox-kvm",
    name: "Fast Sandbox (Firecracker KVM + Docker)",
    description: "Sub-second warm Firecracker microVM profile with Docker-in-sandbox on KVM Linux nodes",
    imageRef: "moyai-sandbox-docker:v2",
    runtimeProfile: "fast-sandbox",
    dockerEnabled: true,
    cpuLimit: "2",
    memoryLimit: "4Gi",
    warmPoolMin: 2,
    warmPoolMax: 10,
    idleTimeoutSeconds: 300,
    repoUrl: null,
    prepareCommands: [],
    env: { MOYAI_DOCKER_ENABLED: "1" },
  },
]

/** LiteLLM registers every auto-router strategy under this litellm_params.model prefix. */
export const AUTO_ROUTER_MODEL_PREFIX = "auto_router/"

/**
 * Name-based fallback for spotting a LiteLLM auto router when deployment
 * metadata (/v1/model/info) is unavailable. The public alias is free-form, so
 * this only catches conventional names like "auto_router/dev" or "auto-router".
 */
export function looksLikeAutoRouterModel(modelId: string) {
  return modelId.startsWith(AUTO_ROUTER_MODEL_PREFIX) || /(?:^|[/_.-])auto[-_]?router(?:$|[/_.-])/i.test(modelId)
}

export function preferredHarness(modelId: string) {
  if (looksLikeAutoRouterModel(modelId)) return "claude-code"
  return /claude|fable|opus|sonnet/i.test(modelId) ? "claude-code" : "codex"
}
