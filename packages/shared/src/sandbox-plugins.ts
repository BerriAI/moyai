import { parse as parseYaml } from "yaml"
import { z } from "zod"
import { PrepareCommands, RuntimeProfileSchema, type Blueprint } from "./catalog.js"

export const SandboxPluginIdSchema = z.string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Use 2-63 lowercase letters, numbers, or hyphens.")

export const SandboxSecuritySchema = z.object({
  runAsRoot: z.boolean().default(false),
  allowSudo: z.boolean().default(false),
  allowPrivilegeEscalation: z.boolean().default(false),
  readOnlyRootFilesystem: z.boolean().default(false),
})
export type SandboxSecurity = z.infer<typeof SandboxSecuritySchema>

export const SandboxTolerationSchema = z.object({
  key: z.string().trim().min(1),
  operator: z.enum(["Exists", "Equal"]).default("Equal"),
  value: z.string().optional(),
  effect: z.enum(["NoSchedule", "PreferNoSchedule", "NoExecute"]).optional(),
})
export type SandboxToleration = z.infer<typeof SandboxTolerationSchema>

export const SandboxPlacementSchema = z.object({
  runtimeClassName: z.string().trim().min(1).optional(),
  nodePool: z.string().trim().min(1).optional(),
  nodeSelector: z.record(z.string()).default({}),
  tolerations: z.array(SandboxTolerationSchema).default([]),
})
export type SandboxPlacement = z.infer<typeof SandboxPlacementSchema>

const SandboxPoolIdSchema = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
export const SandboxPoolSchema = SandboxPlacementSchema.partial().extend({
  id: SandboxPoolIdSchema,
  name: z.string().trim().min(1),
  nodePool: z.string().trim().min(1),
})
export type SandboxPool = z.infer<typeof SandboxPoolSchema>

export const SandboxPoolsConfigSchema = z.object({
  pools: z.array(SandboxPoolSchema),
  blueprintOverrides: z.record(SandboxPluginIdSchema, z.object({
    imageRef: z.string().trim().min(1).optional(),
    poolId: SandboxPoolIdSchema.optional(),
  })),
}).superRefine(({ pools, blueprintOverrides }, ctx) => {
  const ids = new Set<string>()
  pools.forEach(({ id }, index) => {
    if (ids.has(id)) ctx.addIssue({ code: "custom", path: ["pools", index, "id"], message: "Pool IDs must be unique." })
    ids.add(id)
  })
  for (const [id, { poolId }] of Object.entries(blueprintOverrides)) {
    if (poolId && !ids.has(poolId)) {
      ctx.addIssue({ code: "custom", path: ["blueprintOverrides", id, "poolId"], message: "Choose an existing sandbox pool." })
    }
  }
})
export type SandboxPoolsConfig = z.infer<typeof SandboxPoolsConfigSchema>
export const SandboxPoolsUpdateSchema = SandboxPoolsConfigSchema.and(z.object({ revision: z.string().uuid().nullable() }))
export type SandboxPoolsUpdate = z.infer<typeof SandboxPoolsUpdateSchema>
export type SandboxPoolsView = SandboxPoolsUpdate & {
  blueprints: Array<{ id: string; name: string; defaultImageRef: string; imageRef: string; nodePool?: string }>
}

export const SandboxNetworkSchema = z.object({
  mode: z.enum(["default", "restricted", "airgapped"]).default("default"),
  egressAllowlist: z.array(z.string().trim().min(1)).default([]),
})
export type SandboxNetwork = z.infer<typeof SandboxNetworkSchema>

/** What an allowlist can say in place of the hosts a tool needs. */
const NETWORK_PRESETS: Readonly<Record<string, readonly string[]>> = {
  github: ["github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com"],
  npm: ["registry.npmjs.org"],
  pypi: ["pypi.org", "files.pythonhosted.org"],
}

export const allowedHosts = ({ egressAllowlist }: SandboxNetwork): string[] =>
  egressAllowlist.flatMap(entry => Object.hasOwn(NETWORK_PRESETS, entry) ? NETWORK_PRESETS[entry]! : [entry])

export const SandboxLifecycleSchema = z.object({
  cleanupMode: z.enum(["idle_timeout", "after_turn"]).default("idle_timeout"),
  idleTimeoutSeconds: z.number().int().min(30).default(900),
  warmPoolMin: z.number().int().min(0).default(0),
  warmPoolMax: z.number().int().min(0).default(0),
})
export type SandboxLifecycle = z.infer<typeof SandboxLifecycleSchema>

export const SandboxResourcesSchema = z.object({
  cpuRequest: z.string().trim().min(1).optional(),
  cpuLimit: z.string().trim().min(1).default("2"),
  memoryLimit: z.string().trim().min(1).default("4Gi"),
})
export type SandboxResources = z.infer<typeof SandboxResourcesSchema>

export const SandboxPluginManifestSchema = z.object({
  apiVersion: z.literal("moyai.ai/v1").default("moyai.ai/v1"),
  kind: z.literal("SandboxPlugin").default("SandboxPlugin"),
  id: SandboxPluginIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(""),
  version: z.string().trim().min(1).max(64).default("1.0.0"),
  extends: SandboxPluginIdSchema.optional(),
  image: z.string().trim().min(1).optional(),
  imagePullSecret: z.string().trim().min(1).nullable().optional(),
  entrypoint: z.array(z.string().min(1)).min(1).optional(),
  computerUseEnabled: z.boolean().optional(),
  runtimeProfile: RuntimeProfileSchema.optional(),
  resources: SandboxResourcesSchema.partial().optional(),
  security: SandboxSecuritySchema.partial().optional(),
  placement: SandboxPlacementSchema.partial().optional(),
  network: SandboxNetworkSchema.partial().optional(),
  lifecycle: SandboxLifecycleSchema.partial().optional(),
  prepareCommands: PrepareCommands.optional(),
  env: z.record(z.string()).optional(),
}).superRefine((manifest, ctx) => {
  if (!manifest.image && !manifest.extends) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["image"],
      message: "Specify either 'image' or 'extends' in sandbox.yaml.",
    })
  }
})
export type SandboxPluginManifest = z.infer<typeof SandboxPluginManifestSchema>

export const SandboxPluginSourceSchema = z.enum(["builtin", "custom"])
export type SandboxPluginSource = z.infer<typeof SandboxPluginSourceSchema>

export const SandboxPluginSchema = z.object({
  id: SandboxPluginIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(""),
  version: z.string().trim().min(1).max(64).default("1.0.0"),
  source: SandboxPluginSourceSchema.default("custom"),
  extendsTemplateId: SandboxPluginIdSchema.nullable().default(null),
  repoUrl: z.string().trim().min(1).nullable().default(null),
  gitRef: z.string().trim().min(1).nullable().default(null),
  subpath: z.string().trim().min(1).nullable().default(null),
  commitSha: z.string().trim().min(1).nullable().default(null),
  readme: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
  allowedTeamIds: z.array(z.string().trim().min(1)).nullable().default(null),
  imageRef: z.string().trim().min(1),
  inheritsDefaultImage: z.boolean().optional(),
  imagePullSecret: z.string().trim().min(1).nullable().default(null),
  entrypoint: z.array(z.string().min(1)).optional(),
  computerUseEnabled: z.boolean().default(false),
  runtimeProfile: RuntimeProfileSchema.default("portable"),
  resources: SandboxResourcesSchema.default({}),
  security: SandboxSecuritySchema.default({}),
  placement: SandboxPlacementSchema.default({}),
  network: SandboxNetworkSchema.default({}),
  lifecycle: SandboxLifecycleSchema.default({}),
  prepareCommands: PrepareCommands.default([]),
  env: z.record(z.string()).default({}),
  installedBy: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SandboxPlugin = z.infer<typeof SandboxPluginSchema>

export const InstallGitSandboxPluginInputSchema = z.object({
  repoUrl: z.string().trim().min(1, "Enter a Git repository URL."),
  gitRef: z.string().trim().min(1).optional(),
  subpath: z.string().trim().min(1).optional(),
  id: SandboxPluginIdSchema.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  allowedTeamIds: z.array(z.string().trim().min(1)).nullable().optional(),
  imageRef: z.string().trim().min(1).optional(),
  security: SandboxSecuritySchema.partial().optional(),
  placement: SandboxPlacementSchema.partial().optional(),
  network: SandboxNetworkSchema.partial().optional(),
  lifecycle: SandboxLifecycleSchema.partial().optional(),
  resources: SandboxResourcesSchema.partial().optional(),
})
export type InstallGitSandboxPluginInput = z.infer<typeof InstallGitSandboxPluginInputSchema>

export const CreateSandboxPluginInputSchema = z.object({
  id: SandboxPluginIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(""),
  version: z.string().trim().min(1).max(64).default("1.0.0"),
  extendsTemplateId: SandboxPluginIdSchema.nullable().optional(),
  imageRef: z.string().trim().min(1).optional(),
  imagePullSecret: z.string().trim().min(1).nullable().optional(),
  entrypoint: z.array(z.string().min(1)).min(1).optional(),
  computerUseEnabled: z.boolean().optional(),
  runtimeProfile: RuntimeProfileSchema.optional(),
  allowedTeamIds: z.array(z.string().trim().min(1)).nullable().optional(),
  resources: SandboxResourcesSchema.partial().optional(),
  security: SandboxSecuritySchema.partial().optional(),
  placement: SandboxPlacementSchema.partial().optional(),
  network: SandboxNetworkSchema.partial().optional(),
  lifecycle: SandboxLifecycleSchema.partial().optional(),
  prepareCommands: PrepareCommands.optional(),
  env: z.record(z.string()).optional(),
  enabled: z.boolean().default(true),
})
export type CreateSandboxPluginInput = z.infer<typeof CreateSandboxPluginInputSchema>

export const UpdateSandboxPluginInputSchema = CreateSandboxPluginInputSchema
  .omit({ id: true })
  .partial()
  .strict()
export type UpdateSandboxPluginInput = z.infer<typeof UpdateSandboxPluginInputSchema>

const BUILTIN_TIMESTAMP = "2026-01-01T00:00:00.000Z"

export const DEFAULT_SANDBOX_PLUGINS: readonly SandboxPlugin[] = [
  {
    id: "ubuntu-dev",
    name: "Ubuntu Dev (Optional Root)",
    description: "Developer sandbox matching GitHub Actions tooling, with optional sudo/root and persistent /workspace runtimes.",
    version: "1.0.0",
    source: "builtin",
    extendsTemplateId: null,
    repoUrl: null,
    gitRef: null,
    subpath: null,
    commitSha: null,
    readme: null,
    enabled: true,
    allowedTeamIds: null,
    imageRef: "ghcr.io/berriai/moyai-sandbox-ubuntu-dev:2.0.0",
    imagePullSecret: null,
    entrypoint: ["node", "/app/packages/runner/dist/index.js"],
    computerUseEnabled: false,
    runtimeProfile: "portable",
    resources: { cpuRequest: "500m", cpuLimit: "2", memoryLimit: "4Gi" },
    security: { runAsRoot: false, allowSudo: true, allowPrivilegeEscalation: true, readOnlyRootFilesystem: false },
    placement: { nodeSelector: {}, tolerations: [] },
    network: { mode: "default", egressAllowlist: [] },
    lifecycle: { cleanupMode: "idle_timeout", idleTimeoutSeconds: 900, warmPoolMin: 0, warmPoolMax: 0 },
    prepareCommands: [],
    env: {
      MISE_DATA_DIR: "/workspace/.local/share/mise",
      MISE_CACHE_DIR: "/workspace/.cache/mise",
      UV_CACHE_DIR: "/workspace/.cache/uv",
    },
    installedBy: null,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "ubuntu-restricted",
    name: "Ubuntu Restricted (Non-Root)",
    description: "Locked-down Ubuntu 24.04 sandbox running strictly as UID 1000 without sudo or privilege escalation for sensitive teams.",
    version: "1.0.0",
    source: "builtin",
    extendsTemplateId: null,
    repoUrl: null,
    gitRef: null,
    subpath: null,
    commitSha: null,
    readme: null,
    enabled: true,
    allowedTeamIds: null,
    imageRef: "ghcr.io/berriai/moyai-sandbox-ubuntu-restricted:2.0.0",
    imagePullSecret: null,
    entrypoint: ["node", "/app/packages/runner/dist/index.js"],
    computerUseEnabled: false,
    runtimeProfile: "portable",
    resources: { cpuRequest: "500m", cpuLimit: "1", memoryLimit: "2Gi" },
    security: { runAsRoot: false, allowSudo: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: false },
    placement: { nodeSelector: {}, tolerations: [] },
    network: { mode: "restricted", egressAllowlist: [] },
    lifecycle: { cleanupMode: "after_turn", idleTimeoutSeconds: 300, warmPoolMin: 0, warmPoolMax: 0 },
    prepareCommands: [],
    env: {
      MISE_DATA_DIR: "/workspace/.local/share/mise",
      MISE_CACHE_DIR: "/workspace/.cache/mise",
      UV_CACHE_DIR: "/workspace/.cache/uv",
    },
    installedBy: null,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "desktop",
    name: "Desktop & Browser",
    description: "Full Moyai sandbox with Xvfb, Chromium, and open-computer-use for interactive browser and UI testing.",
    version: "1.0.0",
    source: "builtin",
    extendsTemplateId: null,
    repoUrl: null,
    gitRef: null,
    subpath: null,
    commitSha: null,
    readme: null,
    enabled: true,
    allowedTeamIds: null,
    imageRef: "ghcr.io/berriai/moyai:2.0.0",
    imagePullSecret: null,
    entrypoint: ["node", "/app/packages/runner/dist/index.js"],
    computerUseEnabled: true,
    runtimeProfile: "portable",
    resources: { cpuRequest: "500m", cpuLimit: "2", memoryLimit: "4Gi" },
    security: { runAsRoot: false, allowSudo: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: false },
    placement: { nodeSelector: {}, tolerations: [] },
    network: { mode: "default", egressAllowlist: [] },
    lifecycle: { cleanupMode: "idle_timeout", idleTimeoutSeconds: 900, warmPoolMin: 0, warmPoolMax: 0 },
    prepareCommands: [],
    env: { MOYAI_COMPUTER_ENABLED: "true" },
    installedBy: null,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
  {
    id: "minimal",
    name: "Minimal",
    description: "Lightweight Node and Python sandbox for fast cold-start scripting and repository tasks.",
    version: "1.0.0",
    source: "builtin",
    extendsTemplateId: null,
    repoUrl: null,
    gitRef: null,
    subpath: null,
    commitSha: null,
    readme: null,
    enabled: true,
    allowedTeamIds: null,
    imageRef: "ghcr.io/berriai/moyai-sandbox-ubuntu-restricted:2.0.0",
    imagePullSecret: null,
    entrypoint: ["node", "/app/packages/runner/dist/index.js"],
    computerUseEnabled: false,
    runtimeProfile: "portable",
    resources: { cpuRequest: "250m", cpuLimit: "1", memoryLimit: "2Gi" },
    security: { runAsRoot: false, allowSudo: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: false },
    placement: { nodeSelector: {}, tolerations: [] },
    network: { mode: "default", egressAllowlist: [] },
    lifecycle: { cleanupMode: "idle_timeout", idleTimeoutSeconds: 600, warmPoolMin: 0, warmPoolMax: 0 },
    prepareCommands: [],
    env: {},
    installedBy: null,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
  },
]

export function parseSandboxPluginYaml(raw: string): SandboxPluginManifest {
  const parsed = parseYaml(raw)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sandbox.yaml must contain a YAML mapping.")
  }
  return SandboxPluginManifestSchema.parse(parsed)
}

export function normalizePluginSecurity(
  base: Partial<SandboxSecurity> | undefined,
  override: Partial<SandboxSecurity> | undefined,
): SandboxSecurity {
  const merged = SandboxSecuritySchema.parse({
    ...(base ?? {}),
    ...(override ?? {}),
    ...(override?.allowSudo === false && !override?.runAsRoot && override.allowPrivilegeEscalation === undefined
      ? { allowPrivilegeEscalation: false }
      : {}),
  })
  if (!merged.allowSudo && !merged.runAsRoot && merged.allowPrivilegeEscalation) {
    throw Object.assign(new Error("allowSudo: false requires allowPrivilegeEscalation: false (unless runAsRoot is true)."), { statusCode: 400 })
  }
  return merged
}

export function resolveSandboxPluginManifest(
  manifest: SandboxPluginManifest,
  base: SandboxPlugin | undefined,
  meta: {
    source?: SandboxPluginSource
    repoUrl?: string | null
    gitRef?: string | null
    subpath?: string | null
    commitSha?: string | null
    readme?: string | null
    allowedTeamIds?: string[] | null
    installedBy?: string | null
    now?: string
  } = {},
): SandboxPlugin {
  const imageRef = manifest.image ?? base?.imageRef
  if (!imageRef) {
    throw new Error(`Sandbox plugin '${manifest.id}' must specify an image or extend a known template.`)
  }
  const now = meta.now ?? new Date().toISOString()
  return SandboxPluginSchema.parse({
    id: manifest.id,
    name: manifest.name,
    description: manifest.description || base?.description || "",
    version: manifest.version,
    source: meta.source ?? "custom",
    extendsTemplateId: manifest.extends ?? null,
    repoUrl: meta.repoUrl ?? null,
    gitRef: meta.gitRef ?? null,
    subpath: meta.subpath ?? null,
    commitSha: meta.commitSha ?? null,
    readme: meta.readme ?? null,
    enabled: true,
    allowedTeamIds: meta.allowedTeamIds ?? null,
    imageRef,
    inheritsDefaultImage: manifest.image === undefined && (base?.source === "builtin" || base?.inheritsDefaultImage === true),
    imagePullSecret: manifest.imagePullSecret !== undefined ? manifest.imagePullSecret : (base?.imagePullSecret ?? null),
    entrypoint: manifest.entrypoint ?? base?.entrypoint,
    computerUseEnabled: manifest.computerUseEnabled ?? base?.computerUseEnabled ?? false,
    runtimeProfile: manifest.runtimeProfile ?? base?.runtimeProfile ?? "portable",
    resources: { ...(base?.resources ?? {}), ...(manifest.resources ?? {}) },
    security: normalizePluginSecurity(base?.security, manifest.security),
    placement: {
      ...(base?.placement ?? {}),
      ...(manifest.placement ?? {}),
      nodeSelector: { ...(base?.placement.nodeSelector ?? {}), ...(manifest.placement?.nodeSelector ?? {}) },
      tolerations: manifest.placement?.tolerations ?? base?.placement.tolerations ?? [],
    },
    network: {
      ...(base?.network ?? {}),
      ...(manifest.network ?? {}),
      egressAllowlist: manifest.network?.egressAllowlist ?? base?.network.egressAllowlist ?? [],
    },
    lifecycle: { ...(base?.lifecycle ?? {}), ...(manifest.lifecycle ?? {}) },
    prepareCommands: manifest.prepareCommands ?? base?.prepareCommands ?? [],
    env: { ...(base?.env ?? {}), ...(manifest.env ?? {}) },
    installedBy: meta.installedBy ?? null,
    createdAt: now,
    updatedAt: now,
  })
}

export function sandboxPluginToBlueprint(plugin: SandboxPlugin): Blueprint {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    imageRef: plugin.imageRef,
    imagePullSecret: plugin.imagePullSecret,
    runtimeProfile: plugin.runtimeProfile,
    cpuLimit: plugin.resources.cpuLimit,
    cpuRequest: plugin.resources.cpuRequest,
    memoryLimit: plugin.resources.memoryLimit,
    warmPoolMin: plugin.lifecycle.warmPoolMin,
    warmPoolMax: Math.max(1, plugin.lifecycle.warmPoolMax),
    idleTimeoutSeconds: plugin.lifecycle.idleTimeoutSeconds,
    repoUrl: plugin.repoUrl,
    prepareCommands: plugin.prepareCommands,
    env: plugin.env,
    entrypoint: plugin.entrypoint,
    security: plugin.security,
    placement: plugin.placement,
    network: plugin.network,
    cleanupMode: plugin.lifecycle.cleanupMode,
    pluginSource: plugin.source,
    inheritsDefaultImage: plugin.inheritsDefaultImage,
    computerUseEnabled: plugin.computerUseEnabled,
  }
}
