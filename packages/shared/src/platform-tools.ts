import { z } from "zod"
import rawCatalog from "./platform-tools.json" with { type: "json" }

export const PlatformCallerRoleSchema = z.enum(["interactive_user", "bot", "background"])
export type PlatformCallerRole = z.infer<typeof PlatformCallerRoleSchema>

export const PlatformToolAccessSchema = z.enum(["read", "write"])
export type PlatformToolAccess = z.infer<typeof PlatformToolAccessSchema>

export const PlatformFeatureIdSchema = z.enum(["automations", "schedules", "sessions", "bots", "outcomes", "api"])
export type PlatformFeatureId = z.infer<typeof PlatformFeatureIdSchema>

export const PlatformToolSpecSchema = z.object({
  name: z.string().min(1),
  access: PlatformToolAccessSchema,
  description: z.string().min(1),
})
export type PlatformToolSpec = z.infer<typeof PlatformToolSpecSchema>

export const PlatformFeatureSpecSchema = z.object({
  label: z.string().min(1),
  description: z.string().min(1),
  readAllowed: z.array(PlatformCallerRoleSchema),
  writeAllowed: z.array(PlatformCallerRoleSchema),
  tools: z.array(PlatformToolSpecSchema),
})
export type PlatformFeatureSpec = z.infer<typeof PlatformFeatureSpecSchema>

export const PlatformToolCatalogSchema = z.object({
  version: z.string().min(1),
  features: z.object({
    automations: PlatformFeatureSpecSchema,
    schedules: PlatformFeatureSpecSchema,
    sessions: PlatformFeatureSpecSchema,
    bots: PlatformFeatureSpecSchema,
    outcomes: PlatformFeatureSpecSchema,
    api: PlatformFeatureSpecSchema,
  }),
})
export type PlatformToolCatalog = z.infer<typeof PlatformToolCatalogSchema>

export const PLATFORM_TOOLS_CATALOG: PlatformToolCatalog = PlatformToolCatalogSchema.parse(rawCatalog)

export const orchestrationToolErrorClasses = [
  "orchestration.turn_ended", "orchestration.scope_denied", "orchestration.invalid_schedule",
  "orchestration.webhook_unconfigured", "orchestration.pr_access_unverified", "orchestration.pr_closed",
  "orchestration.not_found_or_inaccessible", "orchestration.invalid_target", "orchestration.task_limit",
  "orchestration.operation_conflict", "orchestration.operation_failed", "orchestration.invalid_input",
] as const
export type OrchestrationToolErrorClass = typeof orchestrationToolErrorClasses[number]

export const MOYAI_API_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const
export const MOYAI_API_ROUTE_SLUG_LIMIT = 64
const moyaiApiDenialClasses = ["slack_channel_not_allowed", "slack_public_channel_only", "role_permission_missing"] as const
export type MoyaiApiDenialClass = typeof moyaiApiDenialClasses[number]
const moyaiApiNotFoundClasses = ["route_not_found", "session_not_found", "folder_not_found", "file_not_found", "bot_not_found",
  "parent_session_not_found", "project_not_found"] as const
export type MoyaiApiNotFoundClass = typeof moyaiApiNotFoundClasses[number]
// A 403 or 404 can carry a known cause class; "failed" means no HTTP response.
export const moyaiApiErrorClassPattern = new RegExp(
  `^orchestration\\.moyai_api\\.(${MOYAI_API_METHODS.join("|").toLowerCase()})\\.[a-z0-9_]{1,${MOYAI_API_ROUTE_SLUG_LIMIT}}\\.([45]\\d{2}|failed|(?:${moyaiApiDenialClasses.join("|")})\\.403|(?:${moyaiApiNotFoundClasses.join("|")})\\.404)$`,
)

export function moyaiApiErrorStatus(errorClass: string): number | undefined {
  if (!moyaiApiErrorClassPattern.test(errorClass)) return undefined
  const status = Number(errorClass.slice(errorClass.lastIndexOf(".") + 1))
  return Number.isNaN(status) ? undefined : status
}

export interface ResolvedPlatformFeatures {
  version: string
  role: PlatformCallerRole
  allowedFeatures: PlatformFeatureId[]
  allowedTools: string[]
  features: Record<PlatformFeatureId, {
    label: string
    description: string
    read: boolean
    write: boolean
    tools: PlatformToolSpec[]
  }>
}

export function resolveAllowedPlatformTools(
  role: PlatformCallerRole,
  enabledFeatures?: ReadonlySet<PlatformFeatureId>,
  catalog: PlatformToolCatalog = PLATFORM_TOOLS_CATALOG,
): ResolvedPlatformFeatures {
  const allowedFeatures: PlatformFeatureId[] = []
  const allowedTools: string[] = []
  const features = {} as ResolvedPlatformFeatures["features"]

  for (const featureId of PlatformFeatureIdSchema.options) {
    const spec = catalog.features[featureId]
    const featureEnabled = !enabledFeatures || enabledFeatures.has(featureId)
    const read = featureEnabled && spec.readAllowed.includes(role)
    const write = featureEnabled && spec.writeAllowed.includes(role)
    const tools = spec.tools.filter((tool) => (tool.access === "write" ? write : read))
    if (tools.length > 0) allowedFeatures.push(featureId)
    for (const tool of tools) allowedTools.push(tool.name)
    features[featureId] = {
      label: spec.label,
      description: spec.description,
      read,
      write,
      tools,
    }
  }

  return {
    version: catalog.version,
    role,
    allowedFeatures,
    allowedTools,
    features,
  }
}
