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
  name: z.string(),
  description: z.string().default(""),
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
