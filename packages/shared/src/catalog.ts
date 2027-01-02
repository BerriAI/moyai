import { z } from "zod"
import rawHarnesses from "./harnesses.json" with { type: "json" }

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

// "yolo" auto-approves every harness permission request; "ask" surfaces them for a decision.
export const PermissionModeSchema = z.enum(["yolo", "ask"])
export type PermissionMode = z.infer<typeof PermissionModeSchema>

// Per-harness launch defaults. Env values apply only when neither the turn nor the runner sets them.
export const HarnessDefaultsSchema = z.object({
  permissionMode: PermissionModeSchema.default("yolo"),
  env: z.record(z.string()).default({}),
})
export type HarnessDefaults = z.infer<typeof HarnessDefaultsSchema>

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
  defaults: HarnessDefaultsSchema.optional(),
})
export type HarnessEntry = z.infer<typeof HarnessEntrySchema>

/** Local harnesses can keep their existing sign-in, provider and model configuration. */
export const NATIVE_DEFAULT_MODEL = "native-default"
export function supportsLocalHarnessAuth(harness: Pick<HarnessEntry, "id" | "command" | "args">): boolean {
  const launch: Record<string, { commands: string[]; args: string[] }> = {
    "claude-code": { commands: ["claude-code-acp", "claude-agent-acp"], args: [] },
    codex: { commands: ["codex-acp"], args: [] },
    antigravity: { commands: ["agy"], args: ["acp"] },
    copilot: { commands: ["copilot"], args: ["--acp"] },
  }
  const expected = Object.hasOwn(launch, harness.id) ? launch[harness.id] : undefined
  return Boolean(expected && expected.commands.includes(harness.command)
    && JSON.stringify(expected.args) === JSON.stringify(harness.args))
}

// How the runner treats a catalog harness's process. These fields sit beside each entry in
// harnesses.json but are not part of HarnessEntry, so they never travel in a turn request.
const HarnessProcessSchema = z.object({
  // Other names the same adapter ships under. They launch with the same arguments.
  commandAliases: z.array(z.string()).default([]),
  // The process is kept between turns of a session instead of started for each turn.
  reusable: z.boolean().default(false),
  // A process can be started before the first turn arrives.
  prewarm: z.boolean().default(false),
})
/** Every built-in harness with everything harnesses.json says about it. The harness registry is built from this. */
export const HARNESS_CATALOG = z.array(HarnessEntrySchema.merge(HarnessProcessSchema)).parse(rawHarnesses)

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
  memoryRequest: z.string().optional(),
  // Node disk the scheduler reserves for the sandbox; unset reserves none.
  ephemeralStorageRequest: z.string().optional(),
  // Hard cap: the kubelet evicts a sandbox that writes more than this.
  ephemeralStorageLimit: z.string().optional(),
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
  inheritsDefaultImage: z.boolean().optional(),
  computerUseEnabled: z.boolean().optional(),
})
export type Blueprint = z.infer<typeof BlueprintSchema>

// The single source of harness configuration: identity, launch command, capabilities and defaults.
// Edit harnesses.json to change a harness's default permission mode or launch env. Current env defaults:
// - claude-code MCP_TOOL_TIMEOUT=900000: a user sign-in can outlive the one-minute default tool timeout.
// - claude-code CLAUDE_CODE_EFFORT_LEVEL=medium.
// - claude-code CLAUDE_CODE_DISABLE_AUTO_MEMORY=1: use Moyai Knowledge instead of harness-local memory.
// - codex CODEX_CONFIG enables network in workspace-write; OpenSandbox still constrains egress.
export const DEFAULT_HARNESSES: HarnessEntry[] = z.array(HarnessEntrySchema).parse(rawHarnesses)

const BUILTIN_DEFAULTS = HarnessDefaultsSchema.parse({})

/** Defaults from the catalog this build ships, so an entry from an older control plane still gets them. */
export function harnessDefaults(harnessId: string): HarnessDefaults {
  return DEFAULT_HARNESSES.find(harness => harness.id === harnessId)?.defaults ?? BUILTIN_DEFAULTS
}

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
    memoryRequest: "4Gi",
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
