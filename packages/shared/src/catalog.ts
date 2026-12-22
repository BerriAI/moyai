import { z } from "zod"

export const RuntimeProfileSchema = z.enum(["portable", "fast-sandbox"])
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>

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
  adapterType: z.enum(["acp", "native"]).default("acp"),
  command: z.string(),
  args: z.array(z.string()).default([]),
  nativeStatePaths: z.array(z.string()).default([]),
  // Workspace-relative file admin harness settings merge into before launch.
  // Harnesses without one do not apply admin settings documents.
  settingsFile: z.string().optional(),
  capabilities: HarnessCapabilitiesSchema,
  certified: z.boolean().default(true),
  description: z.string().default(""),
})
export type HarnessEntry = z.infer<typeof HarnessEntrySchema>

export const PrepareCommands = z.array(z.string().max(8192).refine(command => command.trim().length > 0)).max(32)

export const BlueprintSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(""),
  imageRef: z.string(),
  imagePullSecret: z.string().nullable().optional(),
  runtimeProfile: RuntimeProfileSchema.default("portable"),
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
  entrypoint: z.array(z.string().min(1)).optional(),
  security: z.object({
    runAsRoot: z.boolean().default(false),
    allowSudo: z.boolean().default(false),
    allowPrivilegeEscalation: z.boolean().default(false),
    readOnlyRootFilesystem: z.boolean().default(false),
  }).optional(),
  placement: z.object({
    runtimeClassName: z.string().optional(),
    nodePool: z.string().optional(),
    nodeSelector: z.record(z.string()).default({}),
    tolerations: z.array(z.object({
      key: z.string(),
      operator: z.enum(["Exists", "Equal"]).default("Equal"),
      value: z.string().optional(),
      effect: z.enum(["NoSchedule", "PreferNoSchedule", "NoExecute"]).optional(),
    })).default([]),
  }).optional(),
  network: z.object({
    mode: z.enum(["default", "restricted", "airgapped"]).default("default"),
    egressAllowlist: z.array(z.string()).default([]),
  }).optional(),
  cleanupMode: z.enum(["idle_timeout", "after_turn"]).optional(),
  pluginSource: z.enum(["builtin", "custom"]).optional(),
  computerUseEnabled: z.boolean().optional(),
})
export type Blueprint = z.infer<typeof BlueprintSchema>

export const DEFAULT_HARNESSES: HarnessEntry[] = [
  {
    id: "claude-code",
    slug: "claude-code",
    name: "Claude Code",
    version: "0.118.0",
    adapterType: "acp",
    command: "claude-code-acp",
    args: [],
    nativeStatePaths: [".claude"],
    settingsFile: ".claude/settings.json",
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
    adapterType: "acp",
    command: "codex-acp",
    args: [],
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
    adapterType: "acp",
    command: "hermes",
    args: ["acp"],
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
    id: "antigravity",
    slug: "antigravity",
    name: "Antigravity",
    version: "1.5.32",
    adapterType: "acp",
    command: "agy",
    args: ["acp"],
    nativeStatePaths: [".antigravity"],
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
    description: "Google Antigravity CLI (agy) via native ACP v1 stdio mode",
  },
  {
    id: "opencode",
    slug: "opencode",
    name: "OpenCode",
    version: "2.6.6",
    adapterType: "acp",
    command: "opencode",
    args: ["acp"],
    nativeStatePaths: [".local/share/opencode"],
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
    description: "OpenCode coding agent via native ACP v1 stdio mode",
  },
  {
    id: "pi",
    slug: "pi",
    name: "Pi",
    version: "1.10.0",
    adapterType: "acp",
    command: "pi-acp",
    args: [],
    nativeStatePaths: [".pi"],
    capabilities: {
      acpVersion: "1",
      supportsLoadSession: true,
      supportsResume: true,
      supportsInterrupt: true,
      supportsPermissions: false,
      supportsStreaming: true,
      supportsComputerUse: false,
    },
    certified: true,
    description: "Pi coding agent via the pi-acp ACP v1 stdio adapter",
  },
  {
    id: "custom",
    slug: "custom",
    name: "Custom ACP Harness",
    version: "1.0.0",
    adapterType: "acp",
    command: "moyai-custom-acp",
    args: [],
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
    name: "Fast Sandbox (Firecracker KVM)",
    description: "Optional sub-second warm Firecracker microVM profile on KVM/XFS/cgroup-v2 Linux nodes",
    imageRef: "moyai-sandbox:v2",
    runtimeProfile: "fast-sandbox",
    cpuLimit: "2",
    memoryLimit: "4Gi",
    warmPoolMin: 2,
    warmPoolMax: 10,
    idleTimeoutSeconds: 300,
    repoUrl: null,
    prepareCommands: [],
    env: {},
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
  if (/claude|fable|opus|sonnet/i.test(modelId)) return "claude-code"
  if (/gemini|antigravity/i.test(modelId)) return "antigravity"
  return "codex"
}
