import { z } from "zod"

export const IntegrationProviderSchema = z.enum(["slack", "webhook"])
export type IntegrationProvider = z.infer<typeof IntegrationProviderSchema>

export const GatewayMcpServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().optional(),
  transport: z.string().optional(),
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

const GitHubSlug = z.string().trim().max(100).regex(/^[\w.-]+$/)
export const GitHubOAuthSettingsSchema = z.object({
  mode: z.literal("oauth"), clientType: z.enum(["oauth_app", "github_app"]),
  appSlug: GitHubSlug.optional(),
  clientId: GitHubSlug, clientSecret: z.string().trim().min(1).max(256), githubMcp: z.boolean().default(false),
}).strict()

export const GitHubSettingsSchema = z.discriminatedUnion("mode", [
  GitHubOAuthSettingsSchema,
  z.object({
    mode: z.literal("app"), organization: z.string().trim().max(100).regex(/^[\w-]+$/),
    appId: z.string().trim().regex(/^[1-9]\d{0,18}$/), appSlug: GitHubSlug, privateKey: z.string().trim().min(1).max(16384),
  }).strict(),
  z.object({ mode: z.literal("disabled") }).strict(),
])
export type GitHubSettings = z.infer<typeof GitHubSettingsSchema>

/** Blank OAuth secrets preserve the current registration when the client matches. */
export interface GitHubSettingsView {
  settings: GitHubSettings
  revision: string
  callbackUrl: string
  locked: boolean
  persistent: boolean
  setupError: string | null
}

export const GitHubStatusSchema = z.object({
  configured: z.boolean(),
  mode: z.enum(["oauth", "app", "disabled"]),
  organization: z.string().nullable(),
  installed: z.boolean(),
  suspended: z.boolean(),
  installUrl: z.union([z.string().url(), z.literal("/api/github/oauth/start")]).nullable(),
  manageUrl: z.string().url().nullable(),
  repositorySelection: z.enum(["all", "selected"]).nullable(),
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

export const BotSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1, "Enter a bot name."),
  description: z.string().default(""),
  avatarIcon: z.enum(["bot", "code", "terminal", "shield", "sparkles", "workflow"]).default("bot"),
  avatarColor: z.enum(["violet", "blue", "teal", "amber", "rose", "slate"]).default("violet"),
  ownerId: z.string(),
  harnessId: z.string().default("claude-code"),
  blueprintId: z.string().default("portable-default"),
  modelId: z.string().default("gpt-6.2-sol"),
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
