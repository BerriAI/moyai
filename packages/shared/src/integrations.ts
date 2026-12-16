import { z } from "zod"

export const IntegrationProviderSchema = z.enum(["slack", "webhook"])
export type IntegrationProvider = z.infer<typeof IntegrationProviderSchema>

export const GatewayMcpServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().optional(),
  transport: z.string().optional(),
  state: z.enum(["connected", "connect", "external", "unavailable"]).optional(),
  description: z.string().optional(),
})
export type GatewayMcpServer = z.infer<typeof GatewayMcpServerSchema>

export const GitHubRepositorySchema = z.object({
  id: z.string(),
  name: z.string(),
  fullName: z.string(),
  description: z.string(),
  htmlUrl: z.string().url(),
  cloneUrl: z.string().url(),
  defaultBranch: z.string(),
  private: z.boolean(),
  archived: z.boolean(),
})
export type GitHubRepository = z.infer<typeof GitHubRepositorySchema>

export const GitHubStatusSchema = z.object({
  configured: z.boolean(),
  organization: z.string().nullable(),
  installed: z.boolean(),
  suspended: z.boolean(),
  installUrl: z.string().nullable(),
  manageUrl: z.string().url().nullable(),
  repositorySelection: z.enum(["all", "selected"]).nullable(),
  managedApp: z.boolean().optional(),
  canManage: z.boolean().optional(),
  organizations: z.array(z.string()).optional(),
  accountLinkAvailable: z.boolean().optional(),
  linkedAccount: z.string().nullable().optional(),
  permissions: z.object({
    contents: z.enum(["none", "read", "write"]),
    pullRequests: z.enum(["none", "read", "write"]),
  }).nullable(),
})
export type GitHubStatus = z.infer<typeof GitHubStatusSchema>

export const CredentialScopeSchema = z.enum(["org", "user", "session"])
export type CredentialScope = z.infer<typeof CredentialScopeSchema>

export const ConnectionSchema = z.object({
  id: z.string(),
  provider: IntegrationProviderSchema,
  scope: CredentialScopeSchema,
  ownerId: z.string(),
  displayName: z.string(),
  status: z.enum(["connected", "disconnected", "error"]).default("connected"),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Connection = z.infer<typeof ConnectionSchema>

export const botAvatarPresets = [
  "moyai", "bot", "fox", "owl", "frog", "rabbit", "penguin", "cat", "bear", "chick", "axolotl", "mushroom",
] as const

export type BotAvatarPreset = typeof botAvatarPresets[number]
export const botAvatarColors = ["original", "violet", "blue", "teal", "amber", "rose", "slate"] as const

export const BotSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1, "Enter a bot name."),
  description: z.string().default(""),
  avatarIcon: z.enum([...botAvatarPresets, "code", "terminal", "shield", "sparkles", "workflow"]).default("moyai"),
  avatarColor: z.enum(botAvatarColors).default("original"),
  ownerId: z.string(),
  harnessId: z.string().default("claude-code"),
  blueprintId: z.string().default("portable-default"),
  modelId: z.string().default("anthropic/claude-fable-5"),
  systemPrompt: z.string().default(""),
  maxChildSessions: z.number().int().min(0).default(5),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Bot = z.infer<typeof BotSchema>

export const AutomationSchema = z.object({
  id: z.string(),
  name: z.string(),
  ownerId: z.string(),
  botId: z.string().nullable().default(null),
  triggerType: z.enum(["cron", "webhook"]),
  cronExpression: z.string().nullable().default(null),
  webhookProvider: IntegrationProviderSchema.nullable().default(null),
  prompt: z.string(),
  harnessId: z.string().default("claude-code"),
  blueprintId: z.string().default("portable-default"),
  maxConcurrency: z.number().int().min(1).default(1),
  enabled: z.boolean().default(true),
  lastRunAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Automation = z.infer<typeof AutomationSchema>

export const ConnectorSetupSchema = z.object({
  provider: z.enum(["pylon", "linear"]),
  request_id: z.string().uuid().optional(),
  action: z.enum(["configure", "request"]),
  region: z.enum(["us", "eu"]).default("us"),
  audience: z.enum(["personal", "teams", "organization"]).default("personal"),
  teams: z.array(z.string().min(1).max(256)).max(500).default([]),
  token: z.string().min(1).max(4096).regex(/^[!-~]+$/).optional(),
  read_only: z.boolean().default(true),
}).strict().refine(input => {
  if (input.provider === "linear" && input.region !== "us") return false
  if (input.action === "request" && (!input.read_only || input.audience !== "personal")) return false
  return (input.audience === "personal") === !input.token && (input.audience === "teams") === Boolean(input.teams.length)
})
export type ConnectorSetup = z.infer<typeof ConnectorSetupSchema>

export const ConnectorCatalogSchema = z.object({
  action: z.enum(["configure", "request", "none"]),
  teams: z.array(z.object({ id: z.string(), name: z.string(), in_organization: z.boolean() })),
  pending: z.array(z.string()),
  mcps: z.array(GatewayMcpServerSchema),
})
export type ConnectorCatalog = z.infer<typeof ConnectorCatalogSchema>
export const ConnectorReceiptSchema = z.object({ status: z.enum(["created", "pending", "sharing_failed"]), id: z.string() })
export type ConnectorReceipt = z.infer<typeof ConnectorReceiptSchema>

export function connectorTarget(value: string | null) {
  return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined
}

// Generated aliases also identify a specific region and set of tool permissions.
export function connectorVariant(name: string) {
  const match = /^(pylon|linear)_(us|eu)_(ro|rw)_(personal|shared)_([a-f0-9]{12})$/.exec(name)
  if (!match) return
  return { provider: match[1], region: match[2], readOnly: match[3] === "ro", shared: match[4] === "shared", id: match[5] }
}

export function connectorLabel(name: string) {
  const provider = connectorVariant(name)?.provider ?? name.replace(/_(shared|personal(?:_[a-f0-9]{12})?)$/, "")
  return provider.replace(/^pylon$/i, "Pylon").replace(/^linear$/i, "Linear")
}

export function connectorDetails(name: string) {
  const variant = connectorVariant(name)
  if (!variant) return
  const kind = variant.shared ? "Shared account " + variant.id.slice(0, 4) : "Personal sign-in"
  return [kind, ...(variant.provider === "pylon" ? [variant.region.toUpperCase()] : []),
    variant.readOnly ? "Read only" : "Read and write"].join(" · ")
}
